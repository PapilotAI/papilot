import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n.ts';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { useConnectAuth } from './provider.tsx';
import { connectRelayEnvironment, redeemTunnelSession } from './relay-client.ts';

export interface ConnectSessionBootstrap {
  authenticated: boolean;
  remote: boolean;
  enabled: boolean;
  environmentId: string;
  label: string;
  clerkPublishableKey: string;
  clerkJwtTemplate: string;
  relayUrl: string;
  expiresAt: string | null;
}

/**
 * Full-screen authentication gate shown when visiting a remote Papilot Connect tunnel
 * URL without an active 1-hour Connect session cookie.
 */
export function ConnectSignInGate({
  bootstrap,
  onAuthenticated,
}: {
  bootstrap: ConnectSessionBootstrap;
  onAuthenticated: () => void;
}) {
  const auth = useConnectAuth();
  const [phase, setPhase] = useState<'idle' | 'connecting' | 'error'>('idle');
  const [error, setError] = useState('');
  const [showSignIn, setShowSignIn] = useState(false);
  const attemptedForUser = useRef<string>('');
  const attemptGenRef = useRef(0);
  const getRelayTokenRef = useRef(auth.getRelayToken);
  getRelayTokenRef.current = auth.getRelayToken;
  const onAuthenticatedRef = useRef(onAuthenticated);
  onAuthenticatedRef.current = onAuthenticated;

  useEffect(() => () => { attemptGenRef.current += 1; }, []);

  const establishSession = useCallback(async () => {
    if (!auth.signedIn || !bootstrap.relayUrl || !bootstrap.environmentId) return;
    const gen = ++attemptGenRef.current;
    setPhase('connecting');
    setError('');
    try {
      const clerkToken = await getRelayTokenRef.current(bootstrap.clerkJwtTemplate);
      const minted = await connectRelayEnvironment(bootstrap.relayUrl, clerkToken, bootstrap.environmentId);
      await redeemTunnelSession(minted.credential);
      if (attemptGenRef.current !== gen) return;
      onAuthenticatedRef.current();
    } catch (e) {
      if (attemptGenRef.current !== gen) return;
      setPhase('error');
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [auth.signedIn, bootstrap.relayUrl, bootstrap.clerkJwtTemplate, bootstrap.environmentId]);

  useEffect(() => {
    if (!auth.loaded || !auth.signedIn || !auth.user?.id) {
      attemptedForUser.current = '';
      return;
    }
    const attemptKey = `${auth.user.id}:${bootstrap.environmentId}`;
    if (attemptedForUser.current === attemptKey) return;
    attemptedForUser.current = attemptKey;
    void establishSession();
  }, [auth.loaded, auth.signedIn, auth.user?.id, bootstrap.environmentId, establishSession]);

  return (
    <main className="connect-gate">
      <section className="connect-gate-card" aria-labelledby="connect-gate-title">
        <div className="connect-gate-brand">
          <PapilotMark size={40} />
          <h1 id="connect-gate-title">{bootstrap.label || 'Papilot'}</h1>
          <p>{t('Sign in with Papilot Connect to open this remote workspace.')}</p>
        </div>

        {!auth.loaded ? (
          <div className="connect-gate-status" role="status">
            <span className="spinner" />
            <span>{t('Loading Papilot Connect…')}</span>
          </div>
        ) : !auth.signedIn ? (
          auth.loadError ? (
            <div className="connect-gate-error-box">
              <div className="connect-banner is-error" role="alert">
                <Icon name="alert" size={15} />
                <span>{auth.loadError}</span>
              </div>
              <div className="connect-gate-actions">
                <button type="button" className="button primary" onClick={() => window.location.reload()}>
                  {t('Try again')}
                </button>
              </div>
            </div>
          ) : showSignIn && auth.renderSignIn ? (
            auth.renderSignIn()
          ) : (
            <div className="connect-gate-actions">
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  if (auth.renderSignIn) setShowSignIn(true);
                  else auth.openSignIn();
                }}
              >
                {t('Sign in with Papilot Connect')}
              </button>
            </div>
          )
        ) : phase !== 'error' ? (
          <div className="connect-gate-status" role="status">
            <span className="spinner" />
            <span>{t('Verifying access with Papilot Connect…')}</span>
          </div>
        ) : (
          <div className="connect-gate-error-box">
            {error && (
              <div className="connect-banner is-error" role="alert">
                <Icon name="alert" size={15} />
                <span>{error}</span>
              </div>
            )}
            <div className="connect-gate-actions">
              <button type="button" className="button primary" onClick={() => void establishSession()}>
                {t('Try again')}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={async () => {
                  const gen = ++attemptGenRef.current;
                  attemptedForUser.current = '';
                  setError('');
                  setPhase('idle');
                  try {
                    await auth.signOut();
                  } catch (e) {
                    if (attemptGenRef.current !== gen) return;
                    setPhase('error');
                    setError(e instanceof Error ? e.message : String(e));
                  }
                }}
              >
                {t('Switch account')}
              </button>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
