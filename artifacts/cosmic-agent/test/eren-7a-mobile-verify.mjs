import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { startAuthenticatedBrowserSession } from './helpers/authenticated-browser.mjs';

const BASE_URL = process.env.COSMIC_SMOKE_URL || 'http://127.0.0.1:3000';
const CHROMIUM_BIN =
  process.env.CHROMIUM_BIN ||
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell';

async function runMobileVerify() {
  const browser = await startAuthenticatedBrowserSession({
    baseUrl: BASE_URL,
    chromiumPath: CHROMIUM_BIN,
    width: 390,
    height: 844,
    mobile: true,
  });

  const { client, evaluate, waitFor } = browser;

  try {
    // Track every real network POST /api/eren/sessions from CDP Network domain
    const erenPosts = [];
    client.events.length = 0;

    // Wait for composer to mount
    await waitFor('Boolean(document.querySelector("textarea[aria-label=\\"Message Cosmic Agent\\"]"))');

    // Switch to Eren mode using UI clicks
    await evaluate(`(() => {
      document.querySelector('[data-testid="button-mode-switcher"]').click();
    })()`);
    await waitFor('Boolean(document.querySelector("[data-testid=\\"option-mode-eren\\"]"))');
    await evaluate(`(() => {
      document.querySelector('[data-testid="option-mode-eren"]').click();
    })()`);
    await waitFor('document.querySelector("textarea").placeholder.includes("Tell Eren")');

    // Helper: install page-level fetch recorder only to observe exact client POST count & clientRequestId without mocking responses
    await evaluate(`(() => {
      window.__eren7aLogs = { posts: [], sseOpens: [] };
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url || '';
        const method = (init?.method || 'GET').toUpperCase();
        if (url.includes('/api/eren/sessions') && method === 'POST' && !url.includes('/cancel') && !url.includes('/undo') && !url.includes('/steer')) {
          let parsed = null;
          try { parsed = init?.body ? JSON.parse(init.body) : null; } catch {}
          window.__eren7aLogs.posts.push({ ts: Date.now(), url, clientRequestId: parsed?.clientRequestId, task: parsed?.task });
        }
        if (url.includes('/events')) {
          window.__eren7aLogs.sseOpens.push({ ts: Date.now(), url });
        }
        return origFetch(input, init);
      };
    })()`);

    const waitIdle = async () => {
      await waitFor(`(() => {
        const send = document.querySelector('button[aria-label="Send message"]');
        const stop = document.querySelector('[data-testid="button-eren-stop"]');
        return Boolean(send) && !stop;
      })()`, 15_000).catch(() => {});
      await sleep(150);
    };

    const startFreshConversation = async () => {
      await evaluate(`(() => {
        const menuBtn = document.querySelector('button[aria-label="Back to conversations"]');
        if (menuBtn && getComputedStyle(menuBtn).display !== 'none') menuBtn.click();
      })()`);
      await sleep(120);
      await evaluate(`(() => {
        const newChatBtn = document.querySelector('.new-chat-button');
        if (newChatBtn) newChatBtn.click();
        const closeBtn = document.querySelector('button[aria-label="Close conversation history"]');
        if (closeBtn && getComputedStyle(closeBtn).display !== 'none') closeBtn.click();
      })()`);
      await sleep(150);
    };

    const setTextareaValue = async (text) => {
      await evaluate(`(() => {
        const ta = document.querySelector('textarea[aria-label="Message Cosmic Agent"]');
        ta.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(50);
    };

    const dispatchEnter = async () => {
      await client.command('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
      await client.command('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    };

    const getSnapshot = async () =>
      evaluate(`(() => {
        const bubbles = [...document.querySelectorAll('.narrative-user-bubble')].map((el) => el.textContent?.trim() || '');
        const runningStatusCount = document.querySelectorAll('[data-testid="status-eren-running"]').length;
        const stopButtons = document.querySelectorAll('[data-testid="button-eren-stop"]').length;
        const workingTexts = [...document.querySelectorAll('[data-testid="status-eren-running"]')].map((el) => el.textContent?.trim() || '');
        return {
          posts: window.__eren7aLogs.posts.slice(),
          sseOpens: window.__eren7aLogs.sseOpens.slice(),
          bubbles,
          runningStatusCount,
          stopButtons,
          workingTexts,
        };
      })()`);

    // --- TEST 1: Single Enter key send on 390x844 mobile viewport ---
    await setTextareaValue('Mobile 7A enter test');
    await dispatchEnter();
    await waitFor('document.querySelectorAll(".narrative-user-bubble").length >= 1');
    // Sample both immediately and after stream/persistence settles
    const snap1Immediate = await getSnapshot();
    await sleep(900);
    const snap1Settled = await getSnapshot();

    assert.equal(snap1Settled.posts.length, 1, `Enter must emit 1 POST, got ${snap1Settled.posts.length}`);
    assert.ok(snap1Settled.posts[0].clientRequestId, 'POST must include clientRequestId');
    assert.equal(snap1Settled.bubbles.length, 1, `Enter must render 1 user bubble, got ${JSON.stringify(snap1Settled.bubbles)}`);
    assert.ok(snap1Immediate.runningStatusCount <= 1 && snap1Immediate.stopButtons <= 1, 'Never more than 1 running indicator or Stop button');

    await waitIdle();

    // --- TEST 2: Button tap on Submit ---
    await startFreshConversation();
    await evaluate('window.__eren7aLogs.posts.length = 0; window.__eren7aLogs.sseOpens.length = 0;');
    await setTextareaValue('Mobile 7A tap test');
    await evaluate(`(() => {
      document.querySelector('button[aria-label="Send message"]').click();
    })()`);
    await waitFor('document.querySelectorAll(".narrative-user-bubble").length >= 1');
    await sleep(900);
    const snap2 = await getSnapshot();
    assert.equal(snap2.posts.length, 1, `Button tap must emit 1 POST, got ${snap2.posts.length}`);
    assert.equal(snap2.bubbles.length, 1, `Button tap must render 1 user bubble, got ${JSON.stringify(snap2.bubbles)}`);
    assert.ok(snap2.runningStatusCount <= 1 && snap2.stopButtons <= 1);

    await waitIdle();

    // --- TEST 3: IME composition + Enter (Enter ignored while composing; sends after compositionend) ---
    await startFreshConversation();
    await evaluate('window.__eren7aLogs.posts.length = 0; window.__eren7aLogs.sseOpens.length = 0;');
    await setTextareaValue('Mobile 7A IME test');
    await evaluate(`(() => {
      const ta = document.querySelector('textarea[aria-label="Message Cosmic Agent"]');
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'a' }));
      const ev = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { value: true });
      ta.dispatchEvent(ev);
    })()`);
    await sleep(150);
    const duringComp = await getSnapshot();
    assert.equal(duringComp.posts.length, 0, 'Enter during IME composition must NOT send');
    assert.equal(duringComp.bubbles.length, 0, 'Enter during IME composition must NOT render a bubble');

    await evaluate(`(() => {
      const ta = document.querySelector('textarea[aria-label="Message Cosmic Agent"]');
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'Mobile 7A IME test' }));
    })()`);
    await dispatchEnter();
    await waitFor('document.querySelectorAll(".narrative-user-bubble").length >= 1');
    await sleep(900);
    const afterComp = await getSnapshot();
    assert.equal(afterComp.posts.length, 1, `After compositionend + Enter must emit 1 POST, got ${afterComp.posts.length}`);
    assert.equal(afterComp.bubbles.length, 1, `After compositionend + Enter must render 1 user bubble`);

    await waitIdle();

    // --- TEST 4: Rapid double-tap on Submit ---
    await startFreshConversation();
    await evaluate('window.__eren7aLogs.posts.length = 0; window.__eren7aLogs.sseOpens.length = 0;');
    await setTextareaValue('Mobile 7A double tap test');
    await evaluate(`(() => {
      const btn = document.querySelector('button[aria-label="Send message"]');
      btn.click();
      btn.click();
    })()`);
    await waitFor('document.querySelectorAll(".narrative-user-bubble").length >= 1');
    await sleep(900);
    const snap4 = await getSnapshot();
    assert.equal(snap4.posts.length, 1, `Double-tap must emit 1 POST, got ${snap4.posts.length}`);
    assert.equal(snap4.bubbles.length, 1, `Double-tap must render 1 user bubble, got ${JSON.stringify(snap4.bubbles)}`);
    assert.ok(snap4.runningStatusCount <= 1 && snap4.stopButtons <= 1);

    // --- TEST 5: Reload mid/post-run must restore single bubble without duplicates ---
    await client.command('Page.reload', { ignoreCache: false });
    await waitFor('document.readyState === "complete"');
    await waitFor('document.querySelectorAll(".narrative-user-bubble").length >= 1', 15_000);
    await sleep(600);
    const snap5 = await evaluate(`(() => {
      const bubbles = [...document.querySelectorAll('.narrative-user-bubble')].map((el) => el.textContent?.trim() || '');
      const runningStatusCount = document.querySelectorAll('[data-testid="status-eren-running"]').length;
      const stopButtons = document.querySelectorAll('[data-testid="button-eren-stop"]').length;
      const overflowPx = document.documentElement.scrollWidth - window.innerWidth;
      return { bubbles, runningStatusCount, stopButtons, overflowPx };
    })()`);

    assert.equal(
      snap5.bubbles.length,
      1,
      `After reload expected 1 user bubble, got ${JSON.stringify(snap5.bubbles)}`,
    );
    assert.ok(snap5.runningStatusCount <= 1 && snap5.stopButtons <= 1);
    assert.ok(snap5.overflowPx <= 1, `Mobile 390px horizontal overflow must be <= 1px, got ${snap5.overflowPx}`);

    console.log(
      JSON.stringify(
        {
          ok: true,
          viewport: '390x844',
          enterSend: { posts: snap1Settled.posts.length, bubbles: snap1Settled.bubbles.length },
          tapSend: { posts: snap2.posts.length, bubbles: snap2.bubbles.length },
          imeComposition: { duringPosts: duringComp.posts.length, afterPosts: afterComp.posts.length, bubbles: afterComp.bubbles.length },
          doubleTap: { posts: snap4.posts.length, bubbles: snap4.bubbles.length },
          reload: { bubbles: snap5.bubbles.length, overflowPx: snap5.overflowPx },
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
  }
}

runMobileVerify().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
