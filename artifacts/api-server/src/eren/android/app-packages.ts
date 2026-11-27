/**
 * Canonical Android package resolution, login-wall detection,
 * and structured screen summaries shared across Eren's Android tools.
 */

import type { AndroidObservation } from "./types";

const KNOWN_APP_PACKAGES: ReadonlyArray<{
  aliases: readonly string[];
  packageName: string;
  label: string;
}> = [
  {
    aliases: ["instagram", "insta", "ig"],
    packageName: "com.instagram.android",
    label: "Instagram",
  },
  {
    aliases: ["chrome", "google chrome", "browser", "web browser"],
    packageName: "com.android.chrome",
    label: "Google Chrome",
  },
  {
    aliases: ["google", "google app", "google search"],
    packageName: "com.google.android.googlequicksearchbox",
    label: "Google",
  },
  {
    aliases: ["youtube", "yt"],
    packageName: "com.google.android.youtube",
    label: "YouTube",
  },
  {
    aliases: ["whatsapp", "wa"],
    packageName: "com.whatsapp",
    label: "WhatsApp",
  },
  {
    aliases: ["settings", "android settings", "wifi settings", "wi-fi settings"],
    packageName: "com.android.settings",
    label: "Settings",
  },
  {
    aliases: ["gmail", "mail"],
    packageName: "com.google.android.gm",
    label: "Gmail",
  },
  {
    aliases: ["messages", "sms", "text messages"],
    packageName: "com.google.android.apps.messaging",
    label: "Messages",
  },
  {
    aliases: ["maps", "google maps"],
    packageName: "com.google.android.apps.maps",
    label: "Google Maps",
  },
  {
    aliases: ["play store", "google play", "playstore"],
    packageName: "com.android.vending",
    label: "Google Play Store",
  },
  {
    aliases: ["telegram"],
    packageName: "org.telegram.messenger",
    label: "Telegram",
  },
  {
    aliases: ["x", "twitter"],
    packageName: "com.twitter.android",
    label: "X (Twitter)",
  },
  {
    aliases: ["spotify"],
    packageName: "com.spotify.music",
    label: "Spotify",
  },
  {
    aliases: ["camera"],
    packageName: "com.android.camera",
    label: "Camera",
  },
  {
    aliases: ["phone", "dialer", "contacts"],
    packageName: "com.google.android.dialer",
    label: "Phone",
  },
];

export function resolveAndroidPackageName(rawAppOrPackage: string): {
  packageName: string | null;
  label: string;
  isExactPackage: boolean;
} {
  const trimmed = (rawAppOrPackage ?? "").trim();
  if (!trimmed) {
    return { packageName: null, label: "", isExactPackage: false };
  }

  // Exact reverse-DNS Android package identifier (e.g. com.instagram.android)
  if (/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){1,}$/.test(trimmed)) {
    const known = KNOWN_APP_PACKAGES.find(
      (entry) => entry.packageName.toLowerCase() === trimmed.toLowerCase(),
    );
    return {
      packageName: trimmed,
      label: known?.label ?? trimmed,
      isExactPackage: true,
    };
  }

  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ").trim();
  for (const entry of KNOWN_APP_PACKAGES) {
    if (entry.aliases.some((alias) => normalized === alias || normalized.includes(alias))) {
      return {
        packageName: entry.packageName,
        label: entry.label,
        isExactPackage: false,
      };
    }
  }

  return { packageName: null, label: trimmed, isExactPackage: false };
}

export function detectAndroidLoginOrAuthWall(observation: AndroidObservation): {
  requiresLoginOrAuth: boolean;
  signals: string[];
} {
  const combinedText = [
    observation.foregroundPackage ?? "",
    observation.foregroundActivity ?? "",
    ...observation.elements.slice(0, 60).map((e) => `${e.text} ${e.contentDesc} ${e.resourceId}`),
  ]
    .join(" ")
    .toLowerCase();

  const signals: string[] = [];
  if (/\b(log\s*in|sign\s*in|create\s+new\s+account|forgot\s+password)\b/i.test(combinedText)) {
    signals.push("login_prompt");
  }
  if (/\b(password|passcode|enter\s+pin)\b/i.test(combinedText)) {
    signals.push("password_field");
  }
  if (/\b(two[- ]factor|2fa|verification\s+code|enter\s+otp|one[- ]time|confirm\s+your\s+identity)\b/i.test(combinedText)) {
    signals.push("mfa_or_otp_challenge");
  }
  if (/\b(captcha|verify\s+you\s+are\s+human|security\s+check)\b/i.test(combinedText)) {
    signals.push("captcha_or_security_check");
  }

  return {
    requiresLoginOrAuth: signals.length > 0,
    signals,
  };
}

export function summarizeAndroidObservationForTool(obs: AndroidObservation) {
  const loginWall = detectAndroidLoginOrAuthWall(obs);
  return {
    observationId: obs.observationId,
    deviceId: obs.deviceId,
    hostId: obs.hostId,
    capturedAt: obs.capturedAt,
    expiresAt: obs.expiresAt,
    backend: obs.backend,
    screen: obs.screen,
    foregroundPackage: obs.foregroundPackage,
    foregroundActivity: obs.foregroundActivity,
    elementCount: obs.elements.length,
    elements: obs.elements.slice(0, 45).map((el) => ({
      index: el.index,
      text: el.text,
      contentDesc: el.contentDesc,
      resourceId: el.resourceId,
      className: el.className,
      clickable: el.clickable,
      editable: el.editable,
      scrollable: el.scrollable,
      focused: el.focused,
      normalizedBounds: el.normalizedBounds,
      normalizedCenter: el.normalizedCenter,
    })),
    sanitizedHierarchySummary: obs.sanitizedHierarchySummary,
    verificationStatus: obs.verificationStatus,
    requiresLoginOrAuth: loginWall.requiresLoginOrAuth,
    loginSignals: loginWall.signals,
  };
}
