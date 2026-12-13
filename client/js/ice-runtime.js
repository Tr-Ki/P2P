/**
 * Quản lý cấu hình TURN Relay động (Metered TURN API hoặc Coturn URL) lưu ở localStorage
 * giúp vượt Symmetric NAT 4G/5G ↔ Wi-Fi mà không cần sửa source code hay deploy lại.
 */

const TURN_STORAGE_KEY = 'peerdrop_custom_turn_v1';

export function loadSavedTurnConfig(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(TURN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveCustomTurnConfig(cfg, storage = globalThis.localStorage) {
  if (!storage) return;
  if (!cfg) {
    storage.removeItem(TURN_STORAGE_KEY);
    return;
  }
  storage.setItem(TURN_STORAGE_KEY, JSON.stringify(cfg));
}

export function buildTurnIceServersFromConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  if (cfg.mode === 'manual' && cfg.urls) {
    const urls = String(cfg.urls)
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter((s) => /^(stuns?|turns?):/i.test(s));
    if (!urls.length) return [];
    const entry = { urls };
    if (cfg.username) entry.username = String(cfg.username).trim();
    if (cfg.credential) entry.credential = String(cfg.credential).trim();
    return [entry];
  }
  return [];
}

export async function resolveDynamicIceConfig(baseConfig, options = {}) {
  const storage = options.storage ?? globalThis.localStorage;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const saved = options.savedConfig ?? loadSavedTurnConfig(storage);
  const customServers = [];

  if (saved?.mode === 'metered' && saved.domain && saved.apiKey && typeof fetchFn === 'function') {
    const domain = String(saved.domain)
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
    const apiKey = String(saved.apiKey).trim();
    if (domain && apiKey) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      try {
        const res = await fetchFn(
          `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`,
          { signal: ctrl.signal }
        );
        if (res.ok) {
          const dynamicServers = await res.json();
          if (Array.isArray(dynamicServers) && dynamicServers.length) {
            customServers.push(...dynamicServers);
          }
        }
      } catch {
        // Bỏ qua nếu fetch TURN lỗi hoặc quá thời gian, vẫn giữ STUN/TURN mặc định
      } finally {
        clearTimeout(timer);
      }
    }
  } else if (saved?.mode === 'manual') {
    const manualServers = buildTurnIceServersFromConfig(saved);
    if (manualServers.length) {
      customServers.push(...manualServers);
    }
  }

  // Đặt TURN riêng (nếu có) lên trước cụm STUN/TURN mặc định
  const mergedServers = [...customServers, ...(baseConfig?.iceServers || [])];
  const hasTurn = mergedServers.some((s) => {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    return list.some((u) => /^turns?:/i.test(String(u || '')));
  });

  const iceConfig = {
    ...baseConfig,
    iceServers: mergedServers,
  };
  const search = options.search ?? globalThis.location?.search ?? '';
  if (options.forceRelay || new URLSearchParams(search).get('forceRelay') === '1') {
    iceConfig.iceTransportPolicy = 'relay';
  }

  return {
    iceConfig,
    hasTurn,
  };
}
