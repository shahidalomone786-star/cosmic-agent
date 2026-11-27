/**
 * UIAutomator XML + ADB input fallback driver when Artemis Accessibility Helper is unavailable.
 */

import { captureScreencapPng, runAdbText } from "./adb";

export async function dumpUiAutomatorXmlFallback(serial: string): Promise<{
  ok: boolean;
  xml: string;
  error?: string;
}> {
  const dumpPath = "/sdcard/eren_uidump.xml";
  const dumpRes = await runAdbText(["shell", "uiautomator", "dump", dumpPath], {
    serial,
    timeoutMs: 12_000,
  });
  if (!dumpRes.ok) {
    return {
      ok: false,
      xml: "",
      error: dumpRes.stderr || dumpRes.stdout || "uiautomator dump failed",
    };
  }
  const catRes = await runAdbText(["shell", "cat", dumpPath], {
    serial,
    timeoutMs: 8000,
  });
  await runAdbText(["shell", "rm", "-f", dumpPath], { serial, timeoutMs: 4000 }).catch(
    () => undefined,
  );
  if (!catRes.ok || !catRes.stdout.includes("<hierarchy")) {
    return {
      ok: false,
      xml: "",
      error: catRes.stderr || "uiautomator XML dump was empty",
    };
  }
  return { ok: true, xml: catRes.stdout };
}

function escapeAdbInputText(raw: string): string {
  // ADB shell input text interprets %s as space and special shell chars when passed to sh
  return raw
    .replace(/\\/g, "\\\\")
    .replace(/ /g, "%s")
    .replace(/([&|;<>()$`"'*?\[\]#~=%])/g, "\\$1");
}

export async function executeAdbInputFallback(
  serial: string,
  action: {
    action: string;
    x?: number;
    y?: number;
    x1?: number;
    y1?: number;
    x2?: number;
    y2?: number;
    durationMs?: number;
    text?: string;
    key?: string;
    packageName?: string;
    activityName?: string;
  },
): Promise<{ ok: boolean; error?: string }> {
  switch (action.action) {
    case "click": {
      const r = await runAdbText(
        ["shell", "input", "tap", String(Math.round(action.x ?? 0)), String(Math.round(action.y ?? 0))],
        { serial },
      );
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "adb input tap failed" }) };
    }
    case "double_tap": {
      const x = String(Math.round(action.x ?? 0));
      const y = String(Math.round(action.y ?? 0));
      const r1 = await runAdbText(["shell", "input", "tap", x, y], { serial });
      await new Promise((res) => setTimeout(res, 90));
      const r2 = await runAdbText(["shell", "input", "tap", x, y], { serial });
      return {
        ok: r1.ok && r2.ok,
        ...(r1.ok && r2.ok ? {} : { error: r2.stderr || r1.stderr || "double_tap failed" }),
      };
    }
    case "long_press": {
      const x = String(Math.round(action.x ?? 0));
      const y = String(Math.round(action.y ?? 0));
      const dur = String(Math.max(500, Math.round(action.durationMs ?? 900)));
      const r = await runAdbText(["shell", "input", "swipe", x, y, x, y, dur], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "adb long_press failed" }) };
    }
    case "swipe":
    case "scroll": {
      const dur = String(Math.max(150, Math.round(action.durationMs ?? 350)));
      const r = await runAdbText(
        [
          "shell",
          "input",
          "swipe",
          String(Math.round(action.x1 ?? 500)),
          String(Math.round(action.y1 ?? 1600)),
          String(Math.round(action.x2 ?? 500)),
          String(Math.round(action.y2 ?? 600)),
          dur,
        ],
        { serial },
      );
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "adb swipe failed" }) };
    }
    case "type_text": {
      const encoded = escapeAdbInputText(action.text ?? "");
      const r = await runAdbText(["shell", "input", "text", encoded], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "adb input text failed" }) };
    }
    case "clear_text": {
      // Move to end and send repeated DEL keyevents (safe fallback)
      await runAdbText(["shell", "input", "keyevent", "KEYCODE_MOVE_END"], { serial });
      const args = ["shell", "input", "keyevent", ...Array(24).fill("KEYCODE_DEL")];
      const r = await runAdbText(args, { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "adb clear_text failed" }) };
    }
    case "back": {
      const r = await runAdbText(["shell", "input", "keyevent", "KEYCODE_BACK"], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr }) };
    }
    case "home": {
      const r = await runAdbText(["shell", "input", "keyevent", "KEYCODE_HOME"], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr }) };
    }
    case "recents":
    case "app_switch": {
      const r = await runAdbText(["shell", "input", "keyevent", "KEYCODE_APP_SWITCH"], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr }) };
    }
    case "keyboard_action": {
      const key = mapKeyNameToAdbKeycode(action.key ?? "ENTER");
      const r = await runAdbText(["shell", "input", "keyevent", key], { serial });
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr }) };
    }
    case "app_launch": {
      if (!action.packageName || !/^[A-Za-z0-9_.]+$/.test(action.packageName)) {
        return { ok: false, error: "Invalid packageName for app_launch." };
      }
      if (action.activityName && /^[A-Za-z0-9_.$]+$/.test(action.activityName)) {
        const component = `${action.packageName}/${action.activityName}`;
        const r = await runAdbText(["shell", "am", "start", "-n", component], { serial });
        if (r.ok) return { ok: true };
      }
      const r = await runAdbText(
        [
          "shell",
          "monkey",
          "-p",
          action.packageName,
          "-c",
          "android.intent.category.LAUNCHER",
          "1",
        ],
        { serial },
      );
      return { ok: r.ok, ...(r.ok ? {} : { error: r.stderr || "app_launch failed" }) };
    }
    default:
      return { ok: false, error: `Unsupported fallback action '${action.action}'.` };
  }
}

export function mapKeyNameToAdbKeycode(rawKey: string): string {
  const k = rawKey.trim().toUpperCase();
  if (k.startsWith("KEYCODE_")) return k;
  switch (k) {
    case "ENTER":
    case "SEARCH":
    case "GO":
    case "SUBMIT":
      return "KEYCODE_ENTER";
    case "BACK":
      return "KEYCODE_BACK";
    case "HOME":
      return "KEYCODE_HOME";
    case "TAB":
      return "KEYCODE_TAB";
    case "BACKSPACE":
    case "DEL":
      return "KEYCODE_DEL";
    case "ESCAPE":
    case "ESC":
      return "KEYCODE_ESCAPE";
    case "SPACE":
      return "KEYCODE_SPACE";
    case "UP":
      return "KEYCODE_DPAD_UP";
    case "DOWN":
      return "KEYCODE_DPAD_DOWN";
    case "LEFT":
      return "KEYCODE_DPAD_LEFT";
    case "RIGHT":
      return "KEYCODE_DPAD_RIGHT";
    default:
      return "KEYCODE_ENTER";
  }
}

export async function captureObservationFallback(serial: string): Promise<{
  ok: boolean;
  xml: string;
  screenshotBase64: string;
  screenshotSha256: string;
  screenshotByteLength: number;
  error?: string;
}> {
  const [shot, xmlRes] = await Promise.all([
    captureScreencapPng(serial),
    dumpUiAutomatorXmlFallback(serial),
  ]);
  if (!shot.ok) {
    return {
      ok: false,
      xml: xmlRes.xml,
      screenshotBase64: "",
      screenshotSha256: "",
      screenshotByteLength: 0,
      error: shot.error || "Screencap failed",
    };
  }
  return {
    ok: true,
    xml: xmlRes.xml,
    screenshotBase64: shot.base64,
    screenshotSha256: shot.sha256,
    screenshotByteLength: shot.byteLength,
  };
}
