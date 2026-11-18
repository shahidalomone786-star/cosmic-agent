import { useState } from 'react';
import { AppIcon } from '../icons';

async function copyToClipboard(text: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  const copied = document.execCommand('copy');
  area.remove();
  if (!copied) throw new Error('Clipboard access was unavailable.');
}

export function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  const copy = async () => {
    if (copied) return;
    try {
      await copyToClipboard(text);
      setCopied(true);
      setFailed(false);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setFailed(true);
      window.setTimeout(() => setFailed(false), 1800);
    }
  };

  return (
    <button
      type="button"
      className={`copy-feedback ${copied ? 'is-copied' : ''} ${failed ? 'is-failed' : ''}`}
      onClick={() => void copy()}
      aria-label={copied ? 'Copied' : failed ? 'Copy failed' : 'Copy'}
      aria-live="polite"
    >
      {copied ? <AppIcon name="chrome.copied" size={13} /> : <AppIcon name="chrome.copy" size={13} />}
      <span>{copied ? 'Copied' : failed ? 'Try again' : 'Copy'}</span>
    </button>
  );
}