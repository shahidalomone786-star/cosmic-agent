import { AppIcon } from '../icons';
import { CopyButton } from './motion-primitives';
import {
  erenSpeechCoordinator,
  useErenSpeechState,
} from '@/lib/eren-speech-client';

function formatSeconds(totalSec: number): string {
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function SpeechMessageActions({
  messageId,
  text,
  showCopy = false,
  className = '',
}: {
  messageId: string;
  text: string;
  showCopy?: boolean;
  className?: string;
}) {
  const speech = useErenSpeechState();
  const isActive = speech.activeMessageId === messageId;
  const status = isActive ? speech.status : 'idle';
  const speakable = text.trim().length > 0;

  if (!speakable && !showCopy) return null;

  return (
    <div
      className={`speech-actions-group ${isActive ? 'is-active' : ''} ${className}`.trim()}
      data-testid={`speech-actions-${messageId}`}
    >
      {showCopy && speakable && <CopyButton text={text} />}

      {speakable && status === 'idle' && (
        <button
          type="button"
          className="speech-action-btn"
          onClick={() => void erenSpeechCoordinator.listen(messageId, text)}
          title="Listen to response"
          aria-label="Listen to response"
          data-testid={`button-listen-${messageId}`}
        >
          <AppIcon name="chrome.volume2" size={13} />
          <span>Listen</span>
        </button>
      )}

      {speakable && status === 'loading' && (
        <>
          <button
            type="button"
            className="speech-action-btn is-busy"
            disabled
            aria-label="Preparing audio stream"
            data-testid={`status-listen-loading-${messageId}`}
          >
            <AppIcon name="chrome.audioLines" size={13} />
            <span>Starting…</span>
          </button>
          <button
            type="button"
            className="speech-action-btn is-stop"
            onClick={() => erenSpeechCoordinator.stop()}
            aria-label="Stop speech"
            data-testid={`button-speech-stop-${messageId}`}
          >
            <AppIcon name="chrome.stop" size={11} />
            <span>Stop</span>
          </button>
        </>
      )}

      {speakable && (status === 'playing' || status === 'paused') && (
        <>
          {status === 'playing' ? (
            <button
              type="button"
              className="speech-action-btn is-playing"
              onClick={() => void erenSpeechCoordinator.pause()}
              aria-label="Pause playback"
              data-testid={`button-speech-pause-${messageId}`}
            >
              <AppIcon name="chrome.pause" size={13} />
              <span>Pause</span>
            </button>
          ) : (
            <button
              type="button"
              className="speech-action-btn is-paused"
              onClick={() => void erenSpeechCoordinator.resume()}
              aria-label="Resume playback"
              data-testid={`button-speech-resume-${messageId}`}
            >
              <AppIcon name="chrome.play" size={13} />
              <span>Resume</span>
            </button>
          )}
          <button
            type="button"
            className="speech-action-btn is-stop"
            onClick={() => erenSpeechCoordinator.stop()}
            aria-label="Stop playback"
            data-testid={`button-speech-stop-${messageId}`}
          >
            <AppIcon name="chrome.stop" size={11} />
            <span>Stop</span>
          </button>
          <span
            className="speech-progress-readout tabular-nums"
            data-testid={`text-speech-progress-${messageId}`}
            aria-live="polite"
          >
            {speech.totalChunks > 0
              ? `${Math.max(1, speech.currentChunkIndex)}/${speech.totalChunks} · `
              : ''}
            {formatSeconds(speech.elapsedSeconds)}
          </span>
        </>
      )}

      {speakable && status === 'error' && (
        <>
          <button
            type="button"
            className="speech-action-btn is-error"
            onClick={() => void erenSpeechCoordinator.listen(messageId, text)}
            title={speech.error ?? 'Speech unavailable'}
            aria-label="Retry listen"
            data-testid={`button-speech-retry-${messageId}`}
          >
            <AppIcon name="chrome.retry" size={13} />
            <span>Retry Listen</span>
          </button>
          <span
            className="speech-error-hint"
            role="status"
            data-testid={`text-speech-error-${messageId}`}
            title={speech.error ?? undefined}
          >
            {speech.errorCode === 'VOICESTUDIO_NOT_CONFIGURED'
              ? 'VoiceStudio not connected (Settings)'
              : speech.error || 'Playback failed'}
          </span>
        </>
      )}
    </div>
  );
}
