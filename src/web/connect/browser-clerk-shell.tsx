import { ClerkProvider } from '@clerk/react';
import { ClerkAuthBridge, clerkAppearance } from './clerk-bridge.tsx';
import type { ConnectAuthValue } from './provider.tsx';

export default function BrowserClerkShell({
  publishableKey,
  dark,
  onSignOut,
  onAuthChange,
}: {
  publishableKey: string;
  dark: boolean;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  return (
    <ClerkProvider publishableKey={publishableKey} appearance={clerkAppearance(dark)}>
      <ClerkAuthBridge onSignOut={onSignOut} onAuthChange={onAuthChange} />
    </ClerkProvider>
  );
}
