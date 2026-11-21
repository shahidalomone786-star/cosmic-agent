import { AppIcon } from '../icons';
import './independent-agent-workspace.css';

type Props = { projectId?: string; projectName?: string; onExit: () => void };

export function IndependentAgentWorkspace({ projectName = 'Current project', onExit }: Props) {
  return (
    <div className="pix-independent" data-testid="independent-agent-workspace">
      <main className="ia-main" style={{ width: '100%' }}>
        <header className="ia-topbar">
          <div className="ia-breadcrumb">
            <button type="button" className="ia-exit" onClick={onExit} aria-label="Return to chat" data-testid="button-exit-independent-agent">
              <AppIcon name="chrome.back" size={13} />
              <span>Chat</span>
            </button>
            <AppIcon name="chrome.aperture" size={14} />
            <span>{projectName}</span>
            <span>/</span>
            <strong>Agent Mode</strong>
          </div>
        </header>
        <div className="ia-workspace">
          <section className="ia-intro" role="status" aria-live="polite" data-testid="status-independent-agent-disabled">
            <span className="ia-eyebrow">Incomplete agent</span>
            <h1>Incomplete agent — maybe available in the future.</h1>
            <p>This agent mode is currently disabled and cannot be used.</p>
            <div style={{ marginTop: 18 }}>
              <button type="button" className="ia-start-button" onClick={onExit} data-testid="button-return-to-chat">
                <AppIcon name="chrome.back" size={13} /> Return to Chat
              </button>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

export default IndependentAgentWorkspace;
