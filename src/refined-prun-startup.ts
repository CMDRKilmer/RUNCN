import {
  decryptSecrets,
  encryptSecrets,
  isEncryptedSecretBlob,
} from './infrastructure/storage/crypto-secrets';
import {
  decryptWithSessionKey,
  encryptWithSessionKey,
  loadSessionKey,
} from './infrastructure/storage/session-key';
import { needsStartupMarker } from './features/basic/theme-registry';
import { applyThemeAppearance } from './features/basic/theme-appearance';

// Sentinel the page script can recognise as an encrypted value rather
// than a real API key. The real encrypted payload follows after the
// prefix. We use a single short prefix so it is unlikely to collide
// with a real key.
const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';

function isExtensionContext(): boolean {
  return (
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime !== 'undefined' &&
    typeof chrome.runtime.id === 'string' &&
    chrome.runtime.id.length > 0
  );
}

async function startup() {
  if (document.documentElement.classList.contains('refined-prun')) {
    window.postMessage({ type: 'rp-reload-page' }, '*');
    return;
  }
  if (!isExtensionContext()) {
    return;
  }
  let userData: unknown;
  try {
    userData = await loadUserData();
  } catch {
    console.warn('refined-prun: Failed to load user data from storage');
    userData = undefined;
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
            settings?: { theme?: unknown; themeFontSize?: unknown; themeBorders?: unknown };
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
  const config: RefinedPrunConfig = {
    userData,
    version: chrome.runtime.getManifest().version,
    url: {
      manifest: chrome.runtime.getURL('manifest.json'),
      allplanets: chrome.runtime.getURL('json/fallback-fio-responses/allplanets.json'),
      planetsOrbit: chrome.runtime.getURL('json/planets-orbit.json'),
      starMasses: chrome.runtime.getURL('json/star-masses.json'),
      starConnections: chrome.runtime.getURL('json/star-connections.json'),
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

async function loadUserData() {
  const userDataKey = 'rp-user-data';
  const secretKeysKey = 'rp-secret-keys';
  const extensionId = chrome.runtime.id;
  await loadSessionKey();

  window.addEventListener('message', async (e: MessageEvent) => {
    if (e.source !== window) {
      return;
    }
    if (e.origin !== location.origin) {
      return;
    }
    if (e.data.type === 'rp-save-user-data') {
      const { userData, requestId } = e.data as { userData: unknown; requestId?: number };
      try {
        await chrome.storage.local.set({ [userDataKey]: userData });
        window.postMessage({ type: 'rp-user-data-saved', requestId }, location.origin);
      } catch (error) {
        console.warn('refined-prun: Failed to save user data to storage', error);
        const message = error instanceof Error ? error.message : String(error);
        window.postMessage(
          { type: 'rp-user-data-save-failed', requestId, error: message },
          location.origin,
        );
      }
      return;
    }
    if (e.data.type === 'rp-save-secret-keys') {
      if (e.ports.length === 0) {
        return;
      }
      const port = e.ports[0];
      const { secretKeys } = e.data as { secretKeys: Record<string, string> };
      const sanitized: Record<string, string> = {};
      if (typeof secretKeys === 'object' && secretKeys !== null) {
        for (const id of Object.keys(secretKeys)) {
          const value = secretKeys[id];
          if (typeof value === 'string' && value.length > 0) {
            sanitized[id] = value;
          }
        }
      }
      try {
        const encrypted = await encryptSecrets(extensionId, JSON.stringify(sanitized));
        await chrome.storage.local.set({ [secretKeysKey]: encrypted });
      } catch {
        console.warn('refined-prun: Failed to save secret keys to storage');
      }
      // Reply on the transferred port so the ack is delivered only to
      // the page-side postSaveSecretKeys() caller, never broadcast on
      // window.
      port.postMessage({ type: 'rp-secret-keys-saved' });
      return;
    }
    if (e.data.type === 'rp-decrypt-api-key') {
      if (e.ports.length === 0) {
        return;
      }
      const port = e.ports[0];
      const { wrapped } = e.data as { wrapped: string };
      let plaintext: string | null = null;
      try {
        if (typeof wrapped === 'string' && wrapped.startsWith(ENCRYPTED_API_KEY_PREFIX)) {
          const payload = JSON.parse(wrapped.slice(ENCRYPTED_API_KEY_PREFIX.length)) as unknown;
          if (payload && typeof payload === 'object' && 'v' in payload) {
            plaintext = await decryptWithSessionKey(
              payload as { v: number; iv: string; ct: string },
            );
          }
        }
      } catch {
        plaintext = null;
      }
      // Reply on the transferred port so plaintext is delivered only to
      // the page-side resolveApiKey() caller, never broadcast on window.
      port.postMessage({ plaintext });
      return;
    }
  });

  let stored: Record<string, unknown>;
  try {
    stored = await chrome.storage.local.get([userDataKey, secretKeysKey]);
  } catch {
    console.warn('refined-prun: Failed to load data from storage');
    return undefined;
  }
  const userData = stored[userDataKey];
  const storedSecrets = stored[secretKeysKey];
  const secretKeys: Record<string, string> = {};
  if (isEncryptedSecretBlob(storedSecrets)) {
    const json = await decryptSecrets(extensionId, storedSecrets);
    if (json !== null) {
      try {
        const parsed = JSON.parse(json) as Record<string, string>;
        for (const id of Object.keys(parsed)) {
          const value = parsed[id];
          if (typeof value === 'string' && value.length > 0) {
            secretKeys[id] = value;
          }
        }
      } catch {
        console.warn('refined-prun: Failed to parse stored secrets JSON');
      }
    }
  }
  if (userData !== undefined && typeof userData === 'object') {
    const data = userData as { settings?: { translation?: { providerConfigs?: unknown } } };
    const configs = data?.settings?.translation?.providerConfigs as
      Record<string, { apiKey?: string }> | undefined;
    if (configs !== undefined) {
      for (const id of Object.keys(configs)) {
        const config = configs[id];
        if (typeof config === 'object' && config !== null) {
          const realKey = secretKeys[id] ?? '';
          if (realKey.length > 0) {
            try {
              const encrypted = await encryptWithSessionKey(realKey);
              config.apiKey = ENCRYPTED_API_KEY_PREFIX + JSON.stringify(encrypted);
            } catch {
              console.warn('refined-prun: Failed to encrypt API key');
              config.apiKey = '';
            }
          } else {
            config.apiKey = '';
          }
        }
      }
    }
  }
  return userData;
}

async function waitDocumentReady() {
  while (document.head === null || document.body === null) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

void startup();
