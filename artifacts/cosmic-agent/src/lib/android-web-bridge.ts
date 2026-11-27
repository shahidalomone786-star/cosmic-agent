import { useCallback, useEffect, useMemo, useState } from 'react';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: 'accepted' | 'dismissed';
    platform: string;
  }>;
  prompt(): Promise<void>;
}

export interface AndroidWebBridgeCapabilities {
  userAgentSummary: string;
  isAndroid: boolean;
  isAndroidChrome: boolean;
  isStandalonePwa: boolean;
  displayMode: 'standalone' | 'minimal-ui' | 'browser';
  supportsServiceWorker: boolean;
  supportsWebShare: boolean;
  supportsShareFiles: boolean;
  supportsNotificationApi: boolean;
  notificationPermission: NotificationPermission | 'unsupported';
  supportsPushManager: boolean;
  supportsClipboardWrite: boolean;
  supportsFileSelection: boolean;
  supportsAuthorizedExternalLink: boolean;
  supportsUserMediatedAuthHandoff: boolean;
  supportsInstallPrompt: boolean;
  supportsClipboardReadPermissionCheck: boolean;
  online: boolean;
  platform: 'android_chrome' | 'desktop_browser' | 'pwa_standalone' | 'other';
}

export interface PendingSharedContext {
  title: string;
  text: string;
  url: string;
  hasFile: boolean;
  fileName: string | null;
  mimeType: string | null;
  base64Data?: string;
}

export const UNSUPPORTED_BROWSER_ANDROID_CAPABILITIES = [
  {
    id: 'silent_native_instagram_control',
    label: 'Silent control of native Instagram app',
    reason: 'Websites and Android Chrome PWAs cannot silently read, tap, or send messages inside the installed native Instagram app.',
  },
  {
    id: 'android_screen_capture',
    label: 'Unrestricted Android screen capture (getDisplayMedia)',
    reason: 'Android Chrome does not support continuous or background capture of the device screen or external native apps via WebRTC getDisplayMedia.',
  },
  {
    id: 'silent_native_app_control',
    label: 'Arbitrary native Android application control',
    reason: 'Web apps and PWAs run inside the browser sandbox and have zero AccessibilityService or UI injection access.',
  },
  {
    id: 'sms_interception',
    label: 'SMS interception',
    reason: 'Restricted by Android OS security boundaries; Cosmic Agent never reads SMS messages or OTP codes.',
  },
  {
    id: 'notification_interception',
    label: 'System notification interception',
    reason: 'Web browsers and PWAs cannot intercept or read Android system notifications from other applications.',
  },
  {
    id: 'background_webview_automation',
    label: 'Unrestricted background automation',
    reason: 'Installing the PWA adds home-screen launch and Share Target receipt only—it never grants elevated OS permissions or silent background device automation.',
  },
  {
    id: 'cross_app_private_storage_access',
    label: "Access to another application's private session or storage",
    reason: 'Origin and OS sandboxes prevent a PWA from reading cookies, tokens, files, or private storage from any other installed application.',
  },
] as const;

export function detectAndroidWebBridge(): AndroidWebBridgeCapabilities {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      userAgentSummary: 'ssr',
      isAndroid: false,
      isAndroidChrome: false,
      isStandalonePwa: false,
      displayMode: 'browser',
      supportsServiceWorker: false,
      supportsWebShare: false,
      supportsShareFiles: false,
      supportsNotificationApi: false,
      notificationPermission: 'unsupported',
      supportsPushManager: false,
      supportsClipboardWrite: false,
      supportsFileSelection: false,
      supportsAuthorizedExternalLink: false,
      supportsUserMediatedAuthHandoff: false,
      supportsInstallPrompt: false,
      supportsClipboardReadPermissionCheck: false,
      online: true,
      platform: 'other',
    };
  }

  const ua = navigator.userAgent || '';
  const isAndroid = /Android/i.test(ua);
  const isAndroidChrome = isAndroid && /Chrome\/\d+/i.test(ua) && !/EdgA|OPR/i.test(ua);

  const navStandalone = (navigator as unknown as { standalone?: boolean }).standalone === true;
  const matchStandalone =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const matchMinimal =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: minimal-ui)').matches;
  const isStandalonePwa = Boolean(navStandalone || matchStandalone);
  const displayMode: 'standalone' | 'minimal-ui' | 'browser' = isStandalonePwa
    ? 'standalone'
    : matchMinimal
      ? 'minimal-ui'
      : 'browser';

  const supportsServiceWorker = 'serviceWorker' in navigator;
  const supportsWebShare = typeof navigator.share === 'function';
  const supportsShareFiles = typeof navigator.canShare === 'function';
  const supportsNotificationApi = 'Notification' in window;
  const notificationPermission: NotificationPermission | 'unsupported' =
    supportsNotificationApi ? Notification.permission : 'unsupported';
  const supportsPushManager = 'PushManager' in window;
  const supportsClipboardWrite = Boolean(navigator.clipboard?.writeText);
  const supportsFileSelection = typeof document !== 'undefined';
  const supportsAuthorizedExternalLink = true;
  const supportsUserMediatedAuthHandoff = true;
  const supportsInstallPrompt = 'onbeforeinstallprompt' in window && !isStandalonePwa;
  const supportsClipboardReadPermissionCheck = Boolean(
    typeof navigator.permissions?.query === 'function' &&
      typeof navigator.clipboard?.readText === 'function',
  );
  const online = typeof navigator.onLine === 'boolean' ? navigator.onLine : true;

  const platform: AndroidWebBridgeCapabilities['platform'] = isStandalonePwa
    ? 'pwa_standalone'
    : isAndroidChrome
      ? 'android_chrome'
      : !isAndroid
        ? 'desktop_browser'
        : 'other';

  return {
    userAgentSummary: ua.slice(0, 160),
    isAndroid,
    isAndroidChrome,
    isStandalonePwa,
    displayMode,
    supportsServiceWorker,
    supportsWebShare,
    supportsShareFiles,
    supportsNotificationApi,
    notificationPermission,
    supportsPushManager,
    supportsClipboardWrite,
    supportsFileSelection,
    supportsAuthorizedExternalLink,
    supportsUserMediatedAuthHandoff,
    supportsInstallPrompt,
    supportsClipboardReadPermissionCheck,
    online,
    platform,
  };
}

export function buildWebSessionCapabilitiesPayload(
  bridge: AndroidWebBridgeCapabilities,
): Record<string, unknown> {
  return {
    serviceWorker: bridge.supportsServiceWorker,
    webShare: bridge.supportsWebShare,
    shareFiles: bridge.supportsShareFiles,
    notifications: bridge.notificationPermission,
    pushManager: bridge.supportsPushManager,
    clipboardWrite: bridge.supportsClipboardWrite,
    fileSelection: bridge.supportsFileSelection,
    authorizedExternalLink: bridge.supportsAuthorizedExternalLink,
    userMediatedAuthHandoff: bridge.supportsUserMediatedAuthHandoff,
    installPrompt: bridge.supportsInstallPrompt,
    clipboardReadPermissionCheck: bridge.supportsClipboardReadPermissionCheck,
    online: bridge.online,
  };
}

export function useAndroidWebBridge() {
  const [capabilities, setCapabilities] = useState<AndroidWebBridgeCapabilities>(() =>
    detectAndroidWebBridge(),
  );
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    const refresh = () => setCapabilities(detectAndroidWebBridge());

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
      setCapabilities({ ...detectAndroidWebBridge(), supportsInstallPrompt: true });
    };
    const handleAppInstalled = () => {
      setDeferredPrompt(null);
      refresh();
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
    };
  }, []);

  const promptInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    if (!deferredPrompt) return 'unavailable';
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setDeferredPrompt(null);
      }
      setCapabilities(detectAndroidWebBridge());
      return choice.outcome;
    } finally {
      setInstalling(false);
    }
  }, [deferredPrompt]);

  const requestNotificationPermission = useCallback(async (): Promise<NotificationPermission | 'unsupported'> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    const result = await Notification.requestPermission();
    setCapabilities(detectAndroidWebBridge());
    return result;
  }, []);

  const memoizedCapabilities = useMemo(
    () => ({
      ...capabilities,
      supportsInstallPrompt: Boolean(deferredPrompt) || capabilities.supportsInstallPrompt,
    }),
    [capabilities, deferredPrompt],
  );

  const refreshCapabilities = useCallback(() => {
    setCapabilities(detectAndroidWebBridge());
  }, []);

  return {
    capabilities: memoizedCapabilities,
    canPromptInstall: Boolean(deferredPrompt) && !capabilities.isStandalonePwa,
    installing,
    promptInstall,
    requestNotificationPermission,
    refreshCapabilities,
  };
}

export async function consumePendingShareTarget(): Promise<PendingSharedContext | null> {
  if (typeof window === 'undefined' || !('caches' in window)) return null;
  try {
    const cache = await caches.open('cosmic-share-target-v1');
    const metaResp = await cache.match('/shared-meta.json');
    if (!metaResp) return null;

    const meta = (await metaResp.json()) as PendingSharedContext;
    const fileResp = await cache.match('/shared-screenshot');
    let base64Data: string | undefined;
    let mimeType = meta.mimeType;

    if (fileResp) {
      const buf = await fileResp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) {
        bin += String.fromCharCode(bytes[i]!);
      }
      base64Data = btoa(bin);
      mimeType = fileResp.headers.get('Content-Type') || mimeType || 'image/png';
    }

    await cache.delete('/shared-meta.json');
    await cache.delete('/shared-screenshot');

    return {
      ...meta,
      mimeType,
      base64Data,
    };
  } catch {
    return null;
  }
}

export async function readImageFileAsBase64(file: File): Promise<{
  base64Data: string;
  mimeType: string;
  fileName: string;
  sizeBytes: number;
}> {
  const allowed = ['image/png', 'image/jpeg', 'image/webp'];
  if (!allowed.includes(file.type)) {
    throw new Error('Only PNG, JPEG, or WEBP screenshots are accepted.');
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error('Screenshot exceeds the 5 MB upload limit.');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return {
    base64Data: btoa(bin),
    mimeType: file.type,
    fileName: file.name,
    sizeBytes: file.size,
  };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
