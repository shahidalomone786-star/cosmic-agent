import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { AppIcon } from '../icons';
import {
  cloneUserVoiceProfile,
  deleteSpeechCredentials,
  fetchSpeechDeploymentMatrix,
  fetchSpeechSettingsSnapshot,
  fetchSpeechVoicesCatalog,
  fetchUserClonedProfiles,
  revokeAndDeleteVoiceProfile,
  rotateSpeechCredentials,
  saveSpeechCredentials,
  updateSpeechSettings,
  type HostDeploymentReport,
  type SpeechAudioFormat,
  type SpeechCredentialMetadata,
  type SpeechEngineId,
  type SpeechLanguageId,
  type SpeechStyleId,
  type SpeechVoiceOption,
  type UserClonedVoiceProfile,
  type UserSpeechSettings,
} from '@/lib/eren-speech-client';

const ENGINE_OPTIONS: Array<{ id: SpeechEngineId; label: string }> = [
  { id: 'omnivoice', label: 'VoiceStudio · OmniVoice (Multilingual)' },
  { id: 'cosyvoice2', label: 'VoiceStudio · CosyVoice2-0.5B' },
  { id: 'voxcpm2', label: 'VoiceStudio · VoxCPM2' },
  { id: 'kokoro', label: 'Kokoro-82M (CPU Fast)' },
  { id: 'piper', label: 'Piper ONNX (Low-RAM CPU)' },
  { id: 'auto', label: 'Auto (Gateway selects engine)' },
];

const LANGUAGE_OPTIONS: Array<{ id: SpeechLanguageId; label: string }> = [
  { id: 'auto', label: 'Auto (Hindi / Hinglish / En / Bn / As)' },
  { id: 'hi', label: 'Hindi & Hinglish (Devanagari / Roman)' },
  { id: 'en', label: 'English' },
  { id: 'bn', label: 'Bengali (বাংলা)' },
  { id: 'as', label: 'Assamese (অসমীয়া / ৰ-ৱ)' },
];

const STYLE_OPTIONS: Array<{ id: SpeechStyleId; label: string }> = [
  { id: 'neutral', label: 'Neutral' },
  { id: 'conversational', label: 'Conversational' },
  { id: 'clear', label: 'Clear & Measured' },
  { id: 'expressive', label: 'Expressive' },
];

const FORMAT_OPTIONS: Array<{ id: SpeechAudioFormat; label: string }> = [
  { id: 'wav', label: 'WAV (Lossless low-latency)' },
  { id: 'mp3', label: 'MP3 (Compressed)' },
  { id: 'opus', label: 'Opus (Compact stream)' },
];

export function SpeechSettingsSection({ notify }: { notify: (message: string) => void }) {
  const [settings, setSettings] = useState<UserSpeechSettings | null>(null);
  const [credentials, setCredentials] = useState<SpeechCredentialMetadata | null>(null);
  const [voices, setVoices] = useState<SpeechVoiceOption[]>([]);
  const [upstreamConnected, setUpstreamConnected] = useState(false);
  const [upstreamError, setUpstreamError] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<UserClonedVoiceProfile[]>([]);
  const [requiredPhrase, setRequiredPhrase] = useState(
    'I confirm I own this voice or have explicit documented permission to clone it',
  );
  const [deployment, setDeployment] = useState<HostDeploymentReport | null>(null);

  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);

  // Credential editor state (write-only)
  const [credBaseUrl, setCredBaseUrl] = useState('');
  const [credApiKey, setCredApiKey] = useState('');
  const [rotateKeyValue, setRotateKeyValue] = useState('');
  const [credBusy, setCredBusy] = useState(false);
  const [credError, setCredError] = useState('');

  // Voice Cloning Consent state
  const [showClonePanel, setShowClonePanel] = useState(false);
  const [cloneVoiceName, setCloneVoiceName] = useState('');
  const [cloneLanguage, setCloneLanguage] = useState<SpeechLanguageId>('hi');
  const [cloneTranscript, setCloneTranscript] = useState('');
  const [cloneAudioB64, setCloneAudioB64] = useState('');
  const [cloneMimeType, setCloneMimeType] = useState('audio/wav');
  const [cloneFileLabel, setCloneFileLabel] = useState('');
  const [cloneDurationSec, setCloneDurationSec] = useState(6);
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [ownerAttestationName, setOwnerAttestationName] = useState('');
  const [consentStatement, setConsentStatement] = useState('');
  const [confirmationPhraseInput, setConfirmationPhraseInput] = useState('');
  const [cloneBusy, setCloneBusy] = useState(false);
  const [cloneError, setCloneError] = useState('');

  const [showDeployment, setShowDeployment] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [settingsSnap, voiceCat, profileSnap, deployReport] = await Promise.all([
        fetchSpeechSettingsSnapshot(),
        fetchSpeechVoicesCatalog(),
        fetchUserClonedProfiles(),
        fetchSpeechDeploymentMatrix(),
      ]);
      setSettings(settingsSnap.settings);
      setCredentials(settingsSnap.credentials);
      setRequiredPhrase(settingsSnap.requiredConsentPhrase);
      setVoices(voiceCat.voices);
      setUpstreamConnected(voiceCat.upstreamConnected);
      setUpstreamError(voiceCat.upstreamError);
      setProfiles(profileSnap.profiles);
      setDeployment(deployReport);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not load speech settings.');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const applySettingPatch = async (
    patch: Partial<
      Pick<UserSpeechSettings, 'engine' | 'voiceId' | 'language' | 'speed' | 'style' | 'format'>
    >,
  ) => {
    if (!settings) return;
    setSavingSettings(true);
    try {
      const next = await updateSpeechSettings(patch);
      setSettings(next);
      notify('Voice & speech preference updated — takes effect immediately.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to update speech setting.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleSaveCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCredError('');
    setCredBusy(true);
    try {
      const next = await saveSpeechCredentials({
        baseUrl: credBaseUrl.trim(),
        apiKey: credApiKey.trim(),
      });
      setCredentials(next);
      setCredBaseUrl('');
      setCredApiKey('');
      notify('VoiceStudio gateway credentials encrypted and stored server-side.');
      const voiceCat = await fetchSpeechVoicesCatalog();
      setVoices(voiceCat.voices);
      setUpstreamConnected(voiceCat.upstreamConnected);
      setUpstreamError(voiceCat.upstreamError);
    } catch (err) {
      setCredError(err instanceof Error ? err.message : 'Failed to save credentials.');
    } finally {
      setCredBusy(false);
    }
  };

  const handleRotateCredentials = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCredError('');
    setCredBusy(true);
    try {
      const next = await rotateSpeechCredentials({
        newApiKey: rotateKeyValue.trim(),
      });
      setCredentials(next);
      setRotateKeyValue('');
      notify('VoiceStudio key rotated (15-minute previous-key grace active).');
    } catch (err) {
      setCredError(err instanceof Error ? err.message : 'Rotation failed.');
    } finally {
      setCredBusy(false);
    }
  };

  const handleDeleteCredentials = async () => {
    setCredError('');
    setCredBusy(true);
    try {
      const next = await deleteSpeechCredentials();
      setCredentials(next);
      notify('Stored VoiceStudio credentials removed.');
      const voiceCat = await fetchSpeechVoicesCatalog();
      setVoices(voiceCat.voices);
      setUpstreamConnected(voiceCat.upstreamConnected);
      setUpstreamError(voiceCat.upstreamError);
    } catch (err) {
      setCredError(err instanceof Error ? err.message : 'Failed to delete credentials.');
    } finally {
      setCredBusy(false);
    }
  };

  const handleAudioFileSelected = (event: ChangeEvent<HTMLInputElement>) => {
    setCloneError('');
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      setCloneError('Reference audio exceeds the 10 MB upload limit.');
      return;
    }
    setCloneMimeType(file.type || 'audio/wav');
    setCloneFileLabel(`${file.name} (${(file.size / 1024).toFixed(0)} KB)`);
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      setCloneAudioB64(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  };

  const handleCloneSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCloneError('');
    setCloneBusy(true);
    try {
      const res = await cloneUserVoiceProfile({
        voiceName: cloneVoiceName.trim(),
        language: cloneLanguage,
        engine: settings?.engine ?? 'omnivoice',
        audioBase64: cloneAudioB64,
        mimeType: cloneMimeType,
        referenceDurationSec: cloneDurationSec,
        referenceTranscript: cloneTranscript.trim(),
        consentAccepted,
        ownerAttestationName: ownerAttestationName.trim(),
        consentStatement: consentStatement.trim(),
        confirmationPhrase: confirmationPhraseInput.trim(),
        consentTimestamp: new Date().toISOString(),
      });
      setProfiles((prev) => [res.profile, ...prev]);
      setCloneVoiceName('');
      setCloneAudioB64('');
      setCloneFileLabel('');
      setCloneTranscript('');
      setConsentAccepted(false);
      setConfirmationPhraseInput('');
      setShowClonePanel(false);
      notify(`Voice clone "${res.profile.voiceName}" registered with explicit consent.`);
      const voiceCat = await fetchSpeechVoicesCatalog();
      setVoices(voiceCat.voices);
    } catch (err) {
      setCloneError(err instanceof Error ? err.message : 'Voice cloning request rejected.');
    } finally {
      setCloneBusy(false);
    }
  };

  const handleRevokeProfile = async (profileId: string, name: string) => {
    try {
      await revokeAndDeleteVoiceProfile(profileId);
      setProfiles((prev) => prev.filter((p) => p.profileId !== profileId));
      notify(`Consent revoked and voice "${name}" permanently deleted.`);
      await loadAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to revoke voice.');
    }
  };

  return (
    <section
      className="control-section-block speech-settings-section"
      data-testid="section-speech-settings"
    >
      <div className="control-block-heading">
        <div>
          <span className="control-section-kicker">
            <AppIcon name="chrome.volume2" size={12} /> VOICE &amp; SPEECH GATEWAY
          </span>
          <h2>VoiceStudio Speech &amp; Streaming</h2>
        </div>
        <span className="control-count">
          {upstreamConnected
            ? 'VoiceStudio connected'
            : credentials?.configured
              ? 'Gateway configured'
              : 'Gateway unconfigured'}
        </span>
      </div>

      {loading && !settings ? (
        <div className="speech-settings-card">Loading speech configuration…</div>
      ) : (
        <div className="speech-settings-card">
          <div className="speech-gateway-status-row">
            <div className="speech-gateway-status-copy">
              <strong>
                {upstreamConnected
                  ? `Connected via backend gateway (${credentials?.baseUrlHost ?? 'server'})`
                  : 'Private Backend-Only Gateway'}
              </strong>
              <small>
                {upstreamConnected
                  ? 'Sentence-aware streaming active; voice, speed, and language apply live without restarting Eren.'
                  : upstreamError ||
                    'Connect a local CPU or private GPU VoiceStudio endpoint below. Credentials remain encrypted server-side.'}
              </small>
            </div>
            <button
              type="button"
              className="speech-secondary-btn"
              onClick={() => void loadAll()}
              data-testid="button-refresh-speech-settings"
            >
              <AppIcon name="chrome.refresh" size={13} /> Refresh
            </button>
          </div>

          {settings && (
            <div className="speech-controls-grid">
              <label className="speech-field">
                <span>Engine</span>
                <select
                  value={settings.engine}
                  disabled={savingSettings}
                  onChange={(e) =>
                    void applySettingPatch({ engine: e.target.value as SpeechEngineId })
                  }
                  data-testid="select-speech-engine"
                >
                  {ENGINE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="speech-field">
                <span>Voice Identity</span>
                <select
                  value={settings.voiceId}
                  disabled={savingSettings}
                  onChange={(e) => void applySettingPatch({ voiceId: e.target.value })}
                  data-testid="select-speech-voice"
                >
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name} ({v.languages.join('/')})
                    </option>
                  ))}
                </select>
              </label>

              <label className="speech-field">
                <span>Language Mode</span>
                <select
                  value={settings.language}
                  disabled={savingSettings}
                  onChange={(e) =>
                    void applySettingPatch({ language: e.target.value as SpeechLanguageId })
                  }
                  data-testid="select-speech-language"
                >
                  {LANGUAGE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="speech-field">
                <span>Style</span>
                <select
                  value={settings.style}
                  disabled={savingSettings}
                  onChange={(e) =>
                    void applySettingPatch({ style: e.target.value as SpeechStyleId })
                  }
                  data-testid="select-speech-style"
                >
                  {STYLE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="speech-field">
                <span>Audio Format</span>
                <select
                  value={settings.format}
                  disabled={savingSettings}
                  onChange={(e) =>
                    void applySettingPatch({ format: e.target.value as SpeechAudioFormat })
                  }
                  data-testid="select-speech-format"
                >
                  {FORMAT_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="speech-field">
                <span>Speaking Speed ({settings.speed.toFixed(2)}x)</span>
                <input
                  type="range"
                  min="0.75"
                  max="1.5"
                  step="0.05"
                  value={settings.speed}
                  disabled={savingSettings}
                  onChange={(e) =>
                    void applySettingPatch({ speed: Number.parseFloat(e.target.value) })
                  }
                  data-testid="range-speech-speed"
                />
              </label>
            </div>
          )}

          {/* Backend-only VoiceStudio credentials + rotation */}
          <div className="speech-subpanel">
            <div className="speech-subpanel-head">
              <div>
                <strong>Private VoiceStudio Gateway Credentials</strong>
                <small>
                  {credentials?.configured
                    ? `Host: ${credentials.baseUrlHost} · Key: ${credentials.maskedKey ?? 'env-managed'} · v${credentials.keyVersion}${credentials.previousKeyGraceActive ? ' (rotation grace active)' : ''}`
                    : 'Not configured yet. Root tokens are write-only and never sent back to the browser.'}
                </small>
              </div>
              {credentials?.source === 'user_vault' && (
                <button
                  type="button"
                  className="speech-danger-btn"
                  onClick={() => void handleDeleteCredentials()}
                  disabled={credBusy}
                  data-testid="button-delete-speech-credentials"
                >
                  Remove
                </button>
              )}
            </div>

            <form className="speech-cred-form" onSubmit={handleSaveCredentials}>
              <input
                type="url"
                placeholder="https://private-voicestudio.internal:3910"
                value={credBaseUrl}
                onChange={(e) => setCredBaseUrl(e.target.value)}
                disabled={credBusy}
                required
                data-testid="input-voicestudio-url"
              />
              <input
                type="password"
                placeholder="Gateway Bearer Token (write-only)"
                value={credApiKey}
                onChange={(e) => setCredApiKey(e.target.value)}
                disabled={credBusy}
                required
                autoComplete="new-password"
                data-testid="input-voicestudio-key"
              />
              <button
                type="submit"
                className="speech-primary-btn"
                disabled={credBusy || !credBaseUrl.trim() || !credApiKey.trim()}
                data-testid="button-save-voicestudio-creds"
              >
                Save Encrypted
              </button>
            </form>

            {credentials?.source === 'user_vault' && (
              <form className="speech-cred-form" onSubmit={handleRotateCredentials}>
                <input
                  type="password"
                  placeholder="New replacement token for zero-downtime rotation"
                  value={rotateKeyValue}
                  onChange={(e) => setRotateKeyValue(e.target.value)}
                  disabled={credBusy}
                  autoComplete="new-password"
                  data-testid="input-voicestudio-rotate-key"
                />
                <button
                  type="submit"
                  className="speech-secondary-btn"
                  disabled={credBusy || rotateKeyValue.trim().length < 8}
                  data-testid="button-rotate-voicestudio-key"
                >
                  <AppIcon name="chrome.rotateCcw" size={12} /> Rotate Key
                </button>
              </form>
            )}

            {credError && (
              <p className="speech-inline-error" role="alert" data-testid="text-speech-cred-error">
                {credError}
              </p>
            )}
          </div>

          {/* User-Scoped Cloned Voices & Explicit Consent Gate */}
          <div className="speech-subpanel">
            <div className="speech-subpanel-head">
              <div>
                <strong>Personal Voice Clones (Consent-Gated)</strong>
                <small>
                  Strictly user-owned. Uploading audio without signed owner consent is blocked (`403 CONSENT_REQUIRED`).
                </small>
              </div>
              <button
                type="button"
                className="speech-secondary-btn"
                onClick={() => setShowClonePanel((prev) => !prev)}
                data-testid="button-toggle-voice-clone"
              >
                <AppIcon name="chrome.mic" size={13} />
                {showClonePanel ? 'Hide Consent Form' : 'Clone Own Voice'}
              </button>
            </div>

            {profiles.length > 0 && (
              <div className="speech-profiles-list" data-testid="list-cloned-voices">
                {profiles.map((p) => (
                  <div key={p.profileId} className="speech-profile-row" data-testid={`row-cloned-voice-${p.profileId}`}>
                    <div>
                      <strong>{p.voiceName}</strong>
                      <small>
                        Lang: {p.language} · Attested by {p.consent.ownerAttestationName} · Scope: {p.consent.scope}
                      </small>
                    </div>
                    <button
                      type="button"
                      className="speech-danger-btn"
                      onClick={() => void handleRevokeProfile(p.profileId, p.voiceName)}
                      data-testid={`button-revoke-voice-${p.profileId}`}
                    >
                      Revoke &amp; Delete
                    </button>
                  </div>
                ))}
              </div>
            )}

            {showClonePanel && (
              <form className="speech-clone-form" onSubmit={handleCloneSubmit} data-testid="form-voice-clone-consent">
                <div className="speech-controls-grid">
                  <label className="speech-field">
                    <span>Voice Label</span>
                    <input
                      type="text"
                      value={cloneVoiceName}
                      onChange={(e) => setCloneVoiceName(e.target.value)}
                      placeholder="e.g. Shahid Hindi Studio"
                      required
                      data-testid="input-clone-voice-name"
                    />
                  </label>
                  <label className="speech-field">
                    <span>Primary Language</span>
                    <select
                      value={cloneLanguage}
                      onChange={(e) => setCloneLanguage(e.target.value as SpeechLanguageId)}
                    >
                      <option value="hi">Hindi / Hinglish</option>
                      <option value="en">English</option>
                      <option value="bn">Bengali</option>
                      <option value="as">Assamese</option>
                    </select>
                  </label>
                  <label className="speech-field">
                    <span>Reference Sample (WAV/MP3/OGG, 3–60s, max 10MB)</span>
                    <input
                      type="file"
                      accept="audio/*"
                      onChange={handleAudioFileSelected}
                      data-testid="input-clone-audio-file"
                    />
                    {cloneFileLabel && <small>{cloneFileLabel}</small>}
                  </label>
                  <label className="speech-field">
                    <span>Sample Duration (seconds)</span>
                    <input
                      type="number"
                      min={3}
                      max={60}
                      value={cloneDurationSec}
                      onChange={(e) => setCloneDurationSec(Number.parseInt(e.target.value, 10) || 5)}
                    />
                  </label>
                </div>

                <label className="speech-field">
                  <span>Reference Transcript (Optional)</span>
                  <input
                    type="text"
                    value={cloneTranscript}
                    onChange={(e) => setCloneTranscript(e.target.value)}
                    placeholder="Exact spoken words in the reference clip"
                  />
                </label>

                <div className="speech-consent-box">
                  <label className="speech-checkbox-row">
                    <input
                      type="checkbox"
                      checked={consentAccepted}
                      onChange={(e) => setConsentAccepted(e.target.checked)}
                      data-testid="checkbox-clone-consent"
                    />
                    <span>
                      I explicitly attest that I own this voice or hold verifiable written consent, and will not impersonate any third party.
                    </span>
                  </label>
                  <div className="speech-controls-grid">
                    <label className="speech-field">
                      <span>Voice Owner Full Name</span>
                      <input
                        type="text"
                        value={ownerAttestationName}
                        onChange={(e) => setOwnerAttestationName(e.target.value)}
                        placeholder="Owner name"
                        required
                      />
                    </label>
                    <label className="speech-field">
                      <span>Consent Scope Statement</span>
                      <input
                        type="text"
                        value={consentStatement}
                        onChange={(e) => setConsentStatement(e.target.value)}
                        placeholder="I authorize personal TTS use inside Eren only."
                        required
                      />
                    </label>
                  </div>
                  <label className="speech-field">
                    <span>Type exact confirmation phrase: &ldquo;{requiredPhrase}&rdquo;</span>
                    <input
                      type="text"
                      value={confirmationPhraseInput}
                      onChange={(e) => setConfirmationPhraseInput(e.target.value)}
                      placeholder={requiredPhrase}
                      required
                      data-testid="input-clone-confirmation-phrase"
                    />
                  </label>
                </div>

                {cloneError && (
                  <p className="speech-inline-error" role="alert" data-testid="text-clone-error">
                    {cloneError}
                  </p>
                )}

                <div className="speech-clone-actions">
                  <button
                    type="submit"
                    className="speech-primary-btn"
                    disabled={cloneBusy || !cloneAudioB64}
                    data-testid="button-submit-voice-clone"
                  >
                    {cloneBusy ? 'Registering…' : 'Verify Consent & Register Clone'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Host Feasibility & Engine Benchmark Matrix */}
          <div className="speech-subpanel">
            <div className="speech-subpanel-head">
              <div>
                <strong>Deployment Feasibility &amp; Benchmark Matrix</strong>
                <small>
                  {deployment
                    ? `Host: ${deployment.environment.cpuCount} vCPU (${deployment.environment.cpuArch}) · ${deployment.environment.totalRamGb} GiB RAM · ${deployment.environment.gpuAvailable ? 'GPU attached' : 'No GPU'}`
                    : 'Inspecting host telemetry…'}
                </small>
              </div>
              <button
                type="button"
                className="speech-secondary-btn"
                onClick={() => setShowDeployment((prev) => !prev)}
                data-testid="button-toggle-deployment-matrix"
              >
                {showDeployment ? 'Hide Matrix' : 'View Telemetry & Benchmarks'}
              </button>
            </div>

            {showDeployment && deployment && (
              <div className="speech-deployment-details" data-testid="panel-speech-deployment-matrix">
                {deployment.environment.blockers.length > 0 && (
                  <div className="speech-blockers-box">
                    <strong>Current Sandbox Hosting Constraints (Honest Inspection)</strong>
                    <ul>
                      {deployment.environment.blockers.map((b, idx) => (
                        <li key={idx}>{b}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="speech-paths-grid">
                  {deployment.deploymentPaths.map((p) => (
                    <div key={p.id} className="speech-path-card">
                      <strong>{p.title}</strong>
                      <p>{p.summary}</p>
                      <small>Hardware: {p.recommendedHardware}</small>
                      <small>Concurrency: {p.expectedConcurrentCapacity}</small>
                      <code>{p.composeFile}</code>
                    </div>
                  ))}
                </div>
                <div className="speech-bench-table-wrap">
                  <table className="speech-bench-table">
                    <thead>
                      <tr>
                        <th>Engine</th>
                        <th>License</th>
                        <th>Hindi</th>
                        <th>English</th>
                        <th>Bengali</th>
                        <th>Assamese</th>
                        <th>Stream</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deployment.benchmarkMatrix.map((row) => (
                        <tr key={row.engine}>
                          <td>{row.engine}</td>
                          <td>{row.license}</td>
                          <td>{row.hindiQualityStatus}</td>
                          <td>{row.englishQualityStatus}</td>
                          <td>{row.bengaliStatus}</td>
                          <td>{row.assameseStatus}</td>
                          <td>{row.streamingStabilityStatus}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
