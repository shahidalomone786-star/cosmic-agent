import type { PlaywrightPageLike } from "./browser-lifecycle";
import { redactUrlSecrets, scrubUntrustedBrowserText } from "./browser-policy";
import type {
  AccessibilityNodeSummary,
  DomActiveInputElement,
  DomCanvasSurface,
  DomIntelligenceSnapshot,
  DomInteractiveElement,
} from "./browser-types";

function compactAccessibilityNode(
  raw: any,
  depth = 0,
): AccessibilityNodeSummary | null {
  if (!raw || typeof raw !== "object" || depth > 4) return null;
  const node: AccessibilityNodeSummary = {
    role: String(raw.role || "unknown"),
    ...(typeof raw.name === "string" && raw.name
      ? { name: scrubUntrustedBrowserText(raw.name, 120) }
      : {}),
    ...(typeof raw.value === "string" && raw.value
      ? { value: scrubUntrustedBrowserText(raw.value, 80) }
      : {}),
    ...(typeof raw.disabled === "boolean" ? { disabled: raw.disabled } : {}),
  };
  if (Array.isArray(raw.children) && raw.children.length > 0 && depth < 4) {
    const kids = raw.children
      .slice(0, 15)
      .map((child: any) => compactAccessibilityNode(child, depth + 1))
      .filter((item: AccessibilityNodeSummary | null): item is AccessibilityNodeSummary => Boolean(item));
    if (kids.length > 0) {
      node.children = kids;
    }
  }
  return node;
}

export async function collectDomIntelligence(
  page: PlaywrightPageLike,
): Promise<DomIntelligenceSnapshot> {
  let rawA11y: unknown = null;
  try {
    if (typeof page.accessibility?.snapshot === "function") {
      rawA11y = await page.accessibility.snapshot({ interestingOnly: true });
    }
  } catch {
    rawA11y = null;
  }

  const evaluateRawDom = () =>
    page.evaluate(() => {
    const win = (globalThis as any).window;
    const doc = (globalThis as any).document;
    const loc = doc?.location ?? win?.location;
    const vw = Number(win?.innerWidth || 1280);
    const vh = Number(win?.innerHeight || 800);
    const scrollX = Number(win?.scrollX || doc?.documentElement?.scrollLeft || 0);
    const scrollY = Number(win?.scrollY || doc?.documentElement?.scrollTop || 0);
    const docEl = doc?.documentElement;
    const maxX = Math.max(0, Number(docEl?.scrollWidth || vw) - vw);
    const maxY = Math.max(0, Number(docEl?.scrollHeight || vh) - vh);

    const headings: string[] = [];
    const headingNodes = doc?.querySelectorAll?.("h1, h2, h3") ?? [];
    for (let i = 0; i < headingNodes.length && headings.length < 10; i += 1) {
      const text = String(headingNodes[i]?.innerText || headingNodes[i]?.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      if (text) headings.push(text.slice(0, 140));
    }

    const navItems: Array<{ text: string; href?: string }> = [];
    const navLinks = doc?.querySelectorAll?.("nav a[href], header a[href]") ?? [];
    for (let i = 0; i < navLinks.length && navItems.length < 15; i += 1) {
      const el = navLinks[i];
      const text = String(el?.innerText || el?.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      const href = typeof el?.getAttribute === "function" ? el.getAttribute("href") : "";
      if (text) {
        navItems.push({
          text: text.slice(0, 80),
          ...(href ? { href: String(href).slice(0, 200) } : {}),
        });
      }
    }

    const formValidationErrors: string[] = [];
    const errNodes =
      doc?.querySelectorAll?.(
        '[role="alert"], .error, .invalid-feedback, [aria-invalid="true"]',
      ) ?? [];
    for (let i = 0; i < errNodes.length && formValidationErrors.length < 8; i += 1) {
      const el = errNodes[i];
      const msg =
        String(
          el?.validationMessage || el?.innerText || el?.textContent || "",
        )
          .replace(/\s+/g, " ")
          .trim();
      if (msg) formValidationErrors.push(msg.slice(0, 180));
    }

    const bodyText = String(doc?.body?.innerText || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 3500);

    const candidates =
      doc?.querySelectorAll?.(
        'a[href], button, input:not([type="hidden"]), select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="textbox"], [role="combobox"]',
      ) ?? [];

    const interactiveElements: Array<{
      index: number;
      tag: string;
      role: string;
      accessibleName: string;
      label?: string;
      placeholder?: string;
      text?: string;
      inputType?: string;
      name?: string;
      testId?: string;
      href?: string;
      disabled: boolean;
      checked?: boolean;
      required?: boolean;
      validationMessage?: string;
      isSensitive: boolean;
      visible: boolean;
      obscured: boolean;
      boundingBox: { x: number; y: number; width: number; height: number };
      selectorHint: string;
      locatorStrategy: "role" | "label" | "placeholder" | "testid" | "text" | "css";
    }> = [];

    let hasPasswordField = false;

    for (let i = 0; i < candidates.length && interactiveElements.length < 60; i += 1) {
      const el = candidates[i];
      const rect = typeof el?.getBoundingClientRect === "function"
        ? el.getBoundingClientRect()
        : null;
      if (!rect) continue;
      const style = typeof win?.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
      const visible =
        rect.width >= 2 &&
        rect.height >= 2 &&
        style?.display !== "none" &&
        style?.visibility !== "hidden" &&
        style?.opacity !== "0";

      const tag = String(el.tagName || "").toLowerCase();
      const inputType =
        typeof el.getAttribute === "function"
          ? (el.getAttribute("type") || undefined)?.toLowerCase()
          : undefined;
      const nameAttr =
        typeof el.getAttribute === "function"
          ? el.getAttribute("name") || undefined
          : undefined;
      const idAttr =
        typeof el.getAttribute === "function"
          ? el.getAttribute("id") || undefined
          : undefined;
      const ariaLabel =
        typeof el.getAttribute === "function"
          ? el.getAttribute("aria-label") || undefined
          : undefined;
      const placeholder =
        typeof el.getAttribute === "function"
          ? el.getAttribute("placeholder") || undefined
          : undefined;
      const testId =
        typeof el.getAttribute === "function"
          ? el.getAttribute("data-testid") ||
            el.getAttribute("data-test-id") ||
            undefined
          : undefined;
      const explicitRole =
        typeof el.getAttribute === "function"
          ? el.getAttribute("role") || undefined
          : undefined;

      let labelText: string | undefined;
      if (idAttr && doc?.querySelector) {
        const lbl = doc.querySelector(`label[for="${String(idAttr).replace(/"/g, '\\"')}"]`);
        if (lbl) {
          labelText = String(lbl.innerText || lbl.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
        }
      }
      if (!labelText && typeof el.closest === "function") {
        const wrappingLabel = el.closest("label");
        if (wrappingLabel) {
          labelText = String(wrappingLabel.innerText || wrappingLabel.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
        }
      }

      const rawText = String(el.innerText || el.textContent || el.getAttribute?.("value") || "")
        .replace(/\s+/g, " ")
        .trim();

      if (tag === "input" && inputType === "password") {
        hasPasswordField = true;
      }

      const sensitivityText = `${inputType || ""} ${nameAttr || ""} ${idAttr || ""} ${ariaLabel || ""} ${labelText || ""} ${placeholder || ""}`.toLowerCase();
      const isSensitive =
        inputType === "password" ||
        /\b(password|passcode|otp|pin|cvv|cvc|secret|token|ssn)\b/.test(
          sensitivityText,
        );

      const inferredRole =
        explicitRole ||
        (tag === "a"
          ? "link"
          : tag === "button" || (tag === "input" && (inputType === "submit" || inputType === "button"))
            ? "button"
            : tag === "select"
              ? "combobox"
              : tag === "textarea"
                ? "textbox"
                : tag === "input" && inputType === "checkbox"
                  ? "checkbox"
                  : tag === "input" && inputType === "radio"
                    ? "radio"
                    : tag === "input"
                      ? "textbox"
                      : "generic");

      const accessibleName = (
        ariaLabel ||
        labelText ||
        (tag !== "input" && tag !== "textarea" ? rawText : "") ||
        (tag === "input" && (inputType === "submit" || inputType === "button") ? rawText : "") ||
        placeholder ||
        nameAttr ||
        idAttr ||
        ""
      ).slice(0, 120);

      let obscured = false;
      if (visible && typeof doc?.elementFromPoint === "function") {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if (cx >= 0 && cy >= 0 && cx <= vw && cy <= vh) {
          const topEl = doc.elementFromPoint(cx, cy);
          if (topEl && topEl !== el && !el.contains?.(topEl) && !topEl.contains?.(el)) {
            obscured = true;
          }
        }
      }

      let locatorStrategy: "role" | "label" | "placeholder" | "testid" | "text" | "css" =
        "css";
      let selectorHint = tag;
      if (testId) {
        locatorStrategy = "testid";
        selectorHint = `[data-testid="${testId}"]`;
      } else if (labelText) {
        locatorStrategy = "label";
        selectorHint = `${inferredRole}:${labelText}`;
      } else if (accessibleName && inferredRole !== "generic") {
        locatorStrategy = "role";
        selectorHint = `role=${inferredRole}[name="${accessibleName}"]`;
      } else if (placeholder) {
        locatorStrategy = "placeholder";
        selectorHint = `placeholder="${placeholder}"`;
      } else if (rawText) {
        locatorStrategy = "text";
        selectorHint = `text="${rawText.slice(0, 60)}"`;
      } else if (idAttr) {
        selectorHint = `#${idAttr}`;
      } else if (nameAttr) {
        selectorHint = `${tag}[name="${nameAttr}"]`;
      }

      const validationMsg =
        typeof el.validationMessage === "string" && el.validationMessage
          ? el.validationMessage.slice(0, 150)
          : undefined;
      if (validationMsg && !formValidationErrors.includes(validationMsg)) {
        formValidationErrors.push(validationMsg);
      }

      interactiveElements.push({
        index: interactiveElements.length,
        tag,
        role: inferredRole,
        accessibleName,
        ...(labelText ? { label: labelText.slice(0, 100) } : {}),
        ...(placeholder ? { placeholder: placeholder.slice(0, 100) } : {}),
        ...(rawText && !isSensitive ? { text: rawText.slice(0, 100) } : {}),
        ...(inputType ? { inputType } : {}),
        ...(nameAttr ? { name: nameAttr.slice(0, 80) } : {}),
        ...(testId ? { testId: testId.slice(0, 80) } : {}),
        ...(tag === "a" && typeof el.getAttribute === "function" && el.getAttribute("href")
          ? { href: String(el.getAttribute("href")).slice(0, 200) }
          : {}),
        disabled: Boolean(el.disabled || el.getAttribute?.("aria-disabled") === "true"),
        ...(inputType === "checkbox" || inputType === "radio"
          ? { checked: Boolean(el.checked) }
          : {}),
        ...(el.required ? { required: true } : {}),
        ...(validationMsg ? { validationMessage: validationMsg } : {}),
        isSensitive,
        visible,
        obscured,
        boundingBox: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        selectorHint,
        locatorStrategy,
      });
    }

    // Detect CAPTCHA / MFA / Login walls honestly
    const captchaReasons: string[] = [];
    if (
      doc?.querySelector?.(
        'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, .cf-turnstile, [data-sitekey]',
      )
    ) {
      captchaReasons.push("captcha_widget");
    }
    if (
      /\b(verify you are human|i am not a robot|complete the captcha|security challenge)\b/i.test(
        bodyText,
      )
    ) {
      captchaReasons.push("captcha_prompt_text");
    }

    const mfaReasons: string[] = [];
    if (
      doc?.querySelector?.(
        'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="2fa" i]',
      )
    ) {
      mfaReasons.push("otp_input");
    }
    if (
      /\b(two-factor authentication|enter verification code|6-digit code|authenticator app|one-time password)\b/i.test(
        bodyText,
      )
    ) {
      mfaReasons.push("mfa_prompt_text");
    }

    const pathLower = String(loc?.pathname || "").toLowerCase();
    const loginWallDetected =
      hasPasswordField &&
      (/login|signin|sign-in|auth|sso/.test(pathLower) ||
        /\b(sign in|log in|enter your password)\b/i.test(bodyText));

    // Identify safely redacted active/focused input element (never reads password/secret values)
    let activeInputElement: DomActiveInputElement | null = null;
    const activeEl = doc?.activeElement;
    if (activeEl && activeEl !== doc?.body && activeEl !== doc?.documentElement) {
      const aTag = String(activeEl.tagName || "").toLowerCase();
      const aType =
        typeof activeEl.getAttribute === "function"
          ? (activeEl.getAttribute("type") || undefined)?.toLowerCase()
          : undefined;
      const aRole =
        (typeof activeEl.getAttribute === "function"
          ? activeEl.getAttribute("role")
          : undefined) ||
        (aTag === "input" || aTag === "textarea"
          ? "textbox"
          : aTag === "select"
            ? "combobox"
            : activeEl.isContentEditable
              ? "textbox"
              : "focusable");
      const aName =
        (typeof activeEl.getAttribute === "function"
          ? activeEl.getAttribute("aria-label") ||
            activeEl.getAttribute("placeholder") ||
            activeEl.getAttribute("name") ||
            activeEl.getAttribute("id")
          : undefined) || aTag;
      const aSensitivityText = `${aType || ""} ${aName}`.toLowerCase();
      const aIsSensitive =
        aType === "password" ||
        /\b(password|passcode|otp|pin|cvv|cvc|secret|token|ssn)\b/.test(
          aSensitivityText,
        );
      const aRect =
        typeof activeEl.getBoundingClientRect === "function"
          ? activeEl.getBoundingClientRect()
          : null;
      if (aRect && aRect.width >= 2 && aRect.height >= 2) {
        activeInputElement = {
          tag: aTag,
          role: String(aRole),
          accessibleName: String(aName).slice(0, 120),
          ...(aType ? { inputType: aType } : {}),
          isSensitive: aIsSensitive,
          boundingBox: {
            x: Math.round(aRect.left),
            y: Math.round(aRect.top),
            width: Math.round(aRect.width),
            height: Math.round(aRect.height),
          },
        };
      }
    }

    // Detect <canvas> surfaces for HTML5 games, simulations, and design tools
    const canvases: DomCanvasSurface[] = [];
    const canvasNodes = doc?.querySelectorAll?.("canvas") ?? [];
    for (let i = 0; i < canvasNodes.length && canvases.length < 12; i += 1) {
      const c = canvasNodes[i];
      const cRect =
        typeof c?.getBoundingClientRect === "function"
          ? c.getBoundingClientRect()
          : null;
      if (!cRect) continue;
      const cStyle =
        typeof win?.getComputedStyle === "function"
          ? win.getComputedStyle(c)
          : null;
      const cVisible =
        cRect.width >= 8 &&
        cRect.height >= 8 &&
        cStyle?.display !== "none" &&
        cStyle?.visibility !== "hidden" &&
        cStyle?.opacity !== "0";
      const cId =
        typeof c.getAttribute === "function"
          ? c.getAttribute("id") || undefined
          : undefined;
      const attrCtx =
        typeof c.getAttribute === "function"
          ? (
              c.getAttribute("data-engine") ||
              c.getAttribute("data-context") ||
              ""
            ).toLowerCase()
          : "";
      const contextType: DomCanvasSurface["contextType"] = attrCtx.includes("webgl2")
        ? "webgl2"
        : attrCtx.includes("webgl") || attrCtx.includes("three")
          ? "webgl"
          : "2d";
      canvases.push({
        index: i,
        ...(cId ? { id: String(cId).slice(0, 80) } : {}),
        contextType,
        visible: cVisible,
        boundingBox: {
          x: Math.round(cRect.left),
          y: Math.round(cRect.top),
          width: Math.round(cRect.width),
          height: Math.round(cRect.height),
        },
      });
    }

    return {
      rawUrl: String(loc?.href || ""),
      rawTitle: String(doc?.title || ""),
      viewport: { width: vw, height: vh },
      scroll: { x: scrollX, y: scrollY, maxX, maxY },
      headings,
      navItems,
      visibleTextExcerpt: bodyText,
      formValidationErrors,
      interactiveElements,
      activeInputElement,
      canvases,
      signals: {
        hasPasswordField,
        captchaDetected: captchaReasons.length > 0,
        captchaReasons,
        mfaDetected: mfaReasons.length > 0,
        mfaReasons,
        loginWallDetected,
        hasCanvasSurface: canvases.some((c) => c.visible),
      },
    };
  });

  let rawDom!: Awaited<ReturnType<typeof evaluateRawDom>>;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      rawDom = await evaluateRawDom();
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        attempt < 2 &&
        /Execution context was destroyed|Cannot find context|Frame was detached|navigation/i.test(
          msg,
        )
      ) {
        if (typeof (page as { waitForLoadState?: Function }).waitForLoadState === "function") {
          await (page as { waitForLoadState: (state: string, opts?: { timeout?: number }) => Promise<void> })
            .waitForLoadState("domcontentloaded", { timeout: 6_000 })
            .catch(() => undefined);
        }
        await page.waitForTimeout(200).catch(() => undefined);
        continue;
      }
      throw err;
    }
  }

  const interactiveElements: DomInteractiveElement[] = rawDom.interactiveElements.map(
    (item) => ({
      ...item,
      elementId: `el-${item.index}`,
      accessibleName: scrubUntrustedBrowserText(item.accessibleName, 120),
      ...(item.label ? { label: scrubUntrustedBrowserText(item.label, 100) } : {}),
      ...(item.placeholder
        ? { placeholder: scrubUntrustedBrowserText(item.placeholder, 100) }
        : {}),
      ...(item.text ? { text: scrubUntrustedBrowserText(item.text, 100) } : {}),
      ...(item.href ? { href: redactUrlSecrets(item.href) } : {}),
    }),
  );

  return {
    url: redactUrlSecrets(rawDom.rawUrl || page.url() || "about:blank"),
    title: scrubUntrustedBrowserText(rawDom.rawTitle, 200),
    viewport: rawDom.viewport,
    scroll: rawDom.scroll,
    headings: rawDom.headings.map((h) => scrubUntrustedBrowserText(h, 140)),
    navItems: rawDom.navItems.map((n) => ({
      text: scrubUntrustedBrowserText(n.text, 80),
      ...(n.href ? { href: redactUrlSecrets(n.href) } : {}),
    })),
    visibleTextExcerpt: scrubUntrustedBrowserText(rawDom.visibleTextExcerpt, 2500),
    formValidationErrors: rawDom.formValidationErrors.map((e) =>
      scrubUntrustedBrowserText(e, 180),
    ),
    interactiveElements,
    accessibilityTree: compactAccessibilityNode(rawA11y, 0),
    activeInputElement: rawDom.activeInputElement
      ? {
          ...rawDom.activeInputElement,
          accessibleName: scrubUntrustedBrowserText(
            rawDom.activeInputElement.accessibleName,
            120,
          ),
        }
      : null,
    canvases: rawDom.canvases ?? [],
    signals: rawDom.signals,
  };
}
