import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App, { App as NamedApp } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { registerServiceWorker } from './lib/pwa';
import './index.css';

const AppComponent = App || NamedApp;

// Register PWA Service Worker
registerServiceWorker();

// Guard against third-party extension errors (e.g. MetaMask, Ethereum providers, Web3 injection, cross-origin script error)
if (typeof window !== 'undefined') {
  const shouldSuppressError = (msg?: string | null, filename?: string | null, error?: any) => {
    const str = (String(msg || '') + ' ' + String(filename || '') + ' ' + String((error && (error.message || error.stack)) || '')).toLowerCase();
    return (
      str.includes('script error') ||
      str.includes('metamask') ||
      str.includes('failed to connect to metamask') ||
      str.includes('ethereum') ||
      str.includes('web3') ||
      str.includes('chrome-extension://') ||
      str.includes('moz-extension://') ||
      str.includes('safari-extension://') ||
      str.includes('evm') ||
      str.includes('wallet') ||
      str.includes('gsi') ||
      str.includes('accounts.google.com')
    );
  };

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const msg = (reason && (reason.message || reason.stack || reason)) || '';
    if (shouldSuppressError(msg, '', reason)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  window.addEventListener('error', (event) => {
    const msg = event.message || (event.error && event.error.message) || '';
    const filename = event.filename || '';
    if (shouldSuppressError(msg, filename, event.error) || (!filename && (!event.lineno || event.lineno === 0))) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <AppComponent />
    </ErrorBoundary>
  </StrictMode>,
);


