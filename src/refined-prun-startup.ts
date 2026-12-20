import { encryptWithSessionKey, loadSessionKey } from './infrastructure/storage/session-key';
import {
  generateIpcNonce,
  installStorageIpcHost,
  loadStoredSecrets,
} from './infrastructure/storage/ipc-host';
import { S3_SECRET_KEY_ID } from './infrastructure/storage/secret-fields';
import { isExtensionContextValid } from './infrastructure/storage/extension-context';
import {
  clearPendingUserDataSnapshot,
  decidePendingSnapshotRecovery,
  readPendingUserDataSnapshot,
} from './infrastructure/storage/pending-save';
import { needsStartupMarker } from './features/basic/theme-registry';
import { applyThemeAppearance } from './features/basic/theme-appearance';

// Sentinel the page script can recognise as an encrypted value rather
// than a real API key. The real encrypted payload follows after the
// prefix. We use a single short prefix so it is unlikely to collide
// with a real key.
const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';

async function startup() {
  if (document.documentElement.classList.contains('refined-prun')) {
    window.postMessage({ type: 'rp-reload-page' }, '*');
    return;
  }
  if (!isExtensionContextValid()) {
    return;
  }
  const ipcNonce = generateIpcNonce();
  let userData: unknown;
  let userDataLoadFailed = false;
  let userDataLoadError: string | undefined;
  let secretsLoadFailed = false;
  try {
    const loaded = await loadUserData(ipcNonce);
    userData = loaded.userData;
    userDataLoadFailed = loaded.userDataLoadFailed;
    userDataLoadError = loaded.userDataLoadError;
    secretsLoadFailed = loaded.secretsLoadFailed;
  } catch (error) {
    console.warn('refined-prun: Failed to load user data from storage', error);
    userData = undefined;
    userDataLoadFailed = true;
    userDataLoadError = error instanceof Error ? error.message : String(error);
    secretsLoadFailed = true;
  }
  await waitDocumentReady();
  // 首屏防闪：色板写在样式表里的主题（注册表中 mode:'token'，色板在
  // src/features/basic/themes/<id>.css，构建时合并进 dist/refined-prun.css），
  // 只要 data-theme 在游戏脚本恢复执行、React 首次绘制之前就位，第一帧就是
  // 主题底色，不会先闪一帧原生深色。其余主题保持原有加载时序（由 theme.ts
  // 标记），以免改变现有主题的首屏行为。
  const storedSettings =
    userData && typeof userData === 'object' && 'settings' in userData
      ? (
          userData as {
            settings?: {
              theme?: unknown;
              themeFontSize?: unknown;
              themeBorders?: unknown;
              themeIconStyle?: unknown;
              themeTileGap?: unknown;
            };
          }
        ).settings
      : undefined;
  applyThemeAppearance(document.documentElement, storedSettings);
  const storedTheme = storedSettings?.theme;
  if (typeof storedTheme === 'string' && needsStartupMarker(storedTheme)) {
    document.documentElement.dataset.rpTheme = storedTheme;
  }
  const container = document.createElement('refined-prun');
  document.documentElement.appendChild(container);
  const now = Date.now();
  const css = document.createElement('link');
  css.href = chrome.runtime.getURL('refined-prun.css') + '?' + now;
  css.rel = 'stylesheet';
  css.id = 'refined-prun-css';
  await new Promise(resolve => {
    css.onload = resolve;
    container.appendChild(css);
  });
  const rules: { [id: string]: string } = {};
  const sheet = css.sheet!;
  for (let i = 0; i < sheet.cssRules.length; i++) {
    const rule = sheet.cssRules.item(i);
    if (!rule) {
      continue;
    }
    rules[(rule as CSSStyleRule).selectorText] = rule.cssText;
  }
  css.textContent = JSON.stringify(rules);
  // Threat boundary: the config element below is part of the page DOM, so a
  // same-origin script can read the session nonce from it while it exists.
  // The nonce is therefore only used to answer the content script's
  // challenge (it never travels over the transferred port), and the page
  // consumes it exactly once. Removing the remaining exposure requires the
  // privileged operations to run in an extension-origin context instead of
  // the page's MAIN world, which is a larger architectural change than this
  // fix can carry.
  const config: RefinedPrunConfig & { ipcNonce: string } = {
    userData,
    userDataLoadFailed,
    userDataLoadError,
    secretsLoadFailed,
    ipcNonce,
    version: chrome.runtime.getManifest().version,
    url: {
      manifest: chrome.runtime.getURL('manifest.json'),
      allplanets: chrome.runtime.getURL('json/fallback-fio-responses/allplanets.json'),
      planetsOrbit: chrome.runtime.getURL('json/planets-orbit.json'),
      starMasses: chrome.runtime.getURL('json/star-masses.json'),
      starConnections: chrome.runtime.getURL('json/star-connections.json'),
      gateways: chrome.runtime.getURL('json/gateways.json'),
      planetEnv: chrome.runtime.getURL('json/planet-env.json'),
      stationData: chrome.runtime.getURL('json/stations.json'),
      stlSegments: chrome.runtime.getURL('json/stl-segments.json'),
      transitSpeedTable: chrome.runtime.getURL('json/transit-speed-table.json'),
    },
  };
  // Keep the module script and the config payload in separate <script>
  // elements. Combining `src` and inline `textContent` on the same script
  // is unreliable across browsers (some clear the inline content once the
  // module starts executing), which made config.json parse fail and the
  // page go blank.
  const configScript = document.createElement('script');
  configScript.type = 'application/json';
  configScript.id = 'refined-prun-config';
  configScript.textContent = JSON.stringify(config);
  container.appendChild(configScript);
  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('refined-prun.js') + '?' + now;
  script.type = 'module';
  script.id = 'refined-prun-js';
  container.appendChild(script);
}

interface StartupLoadResult {
  userData: unknown;
  userDataLoadFailed: boolean;
  userDataLoadError?: string;
  secretsLoadFailed: boolean;
}

async function recoverPendingUserData(userDataKey: string): Promise<void> {
  const pending = readPendingUserDataSnapshot();
  if (pending === null) {
    return;
  }
  try {
    const stored = await chrome.storage.local.get(userDataKey);
    const decision = decidePendingSnapshotRecovery(pending, stored[userDataKey]);
    if (decision === 'discard') {
      console.warn(
        'refined-prun: Discarding pending user data snapshot because stored data changed',
      );
      clearPendingUserDataSnapshot();
      return;
    }
    if (decision === 'restore') {
      await chrome.storage.local.set({ [userDataKey]: pending.data });
    }
    clearPendingUserDataSnapshot();
  } catch (error) {
    console.warn('refined-prun: Failed to recover pending user data snapshot', error);
  }
}

async function loadUserData(ipcNonce: string): Promise<StartupLoadResult> {
  const userDataKey = 'rp-user-data';
  const secretKeysKey = 'rp-secret-keys';
  const extensionId = chrome.runtime.id;
  let userData: unknown;
  let userDataLoadFailed = false;
  let userDataLoadError: string | undefined;
  let secretsLoadFailed = true;
  try {
    try {
      await loadSessionKey();
    } catch {
      console.warn('refined-prun: Failed to load session key');
    }
    await recoverPendingUserData(userDataKey);

    const stored = await chrome.storage.local.get([userDataKey, secretKeysKey]);
    userData = stored[userDataKey];
    const secretResult = await loadStoredSecrets(stored[secretKeysKey], extensionId, secretKeysKey);
    secretsLoadFailed = !secretResult.ok;
    const secretKeys = secretResult.secrets;
    if (userData !== null && typeof userData === 'object') {
      const data = userData as {
        settings?: {
          translation?: { providerConfigs?: unknown };
          cloudSync?: { s3?: unknown };
        };
      };
      const configs = data?.settings?.translation?.providerConfigs;
      if (typeof configs === 'object' && configs !== null) {
        const configMap = configs as Record<string, { apiKey?: string }>;
        for (const id of Object.keys(configMap)) {
          const config = configMap[id];
          if (typeof config === 'object' && config !== null) {
            const realKey = secretKeys[id] ?? '';
            if (realKey.length > 0) {
              try {
                const encrypted = await encryptWithSessionKey(realKey);
                config.apiKey = ENCRYPTED_API_KEY_PREFIX + JSON.stringify(encrypted);
              } catch {
                console.warn('refined-prun: Failed to encrypt API key');
                config.apiKey = '';
                secretsLoadFailed = true;
              }
            } else {
              config.apiKey = '';
            }
          }
        }
      }
      const s3 = data?.settings?.cloudSync?.s3;
      if (typeof s3 === 'object' && s3 !== null) {
        const s3Config = s3 as { secretAccessKey?: string };
        const realS3Secret = secretKeys[S3_SECRET_KEY_ID] ?? '';
        if (realS3Secret.length > 0) {
          try {
            const encrypted = await encryptWithSessionKey(realS3Secret);
            s3Config.secretAccessKey = ENCRYPTED_API_KEY_PREFIX + JSON.stringify(encrypted);
          } catch {
            console.warn('refined-prun: Failed to encrypt S3 secret key');
            s3Config.secretAccessKey = '';
            secretsLoadFailed = true;
          }
        } else {
          s3Config.secretAccessKey = '';
        }
      }
    }
  } catch (error) {
    console.warn('refined-prun: Failed to load data from storage', error);
    userData = undefined;
    userDataLoadFailed = true;
    userDataLoadError = error instanceof Error ? error.message : String(error);
    secretsLoadFailed = true;
  }
  installStorageIpcHost({
    ipcNonce,
    userDataKey,
    secretKeysKey,
    userDataLoadFailed,
    secretsLoadFailed,
  });
  return { userData, userDataLoadFailed, userDataLoadError, secretsLoadFailed };
}

async function waitDocumentReady() {
  while (document.head === null || document.body === null) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

void startup();
