import { ClerkProvider } from '@clerk/react';
import { ClerkAuthBridge, clerkAppearance } from './clerk-bridge.tsx';
import type { ConnectApiFn, ConnectAuthValue } from './provider.tsx';

export default function BrowserClerkShell({
  publishableKey,
  dark,
  api,
  onSignOut,
  onAuthChange,
}: {
  publishableKey: string;
  dark: boolean;
  api?: ConnectApiFn;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  return (
    <ClerkProvider publishableKey={publishableKey} appearance={clerkAppearance(dark)}>
      <ClerkAuthBridge api={api} onSignOut={onSignOut} onAuthChange={onAuthChange} />
    </ClerkProvider>
  );
}
