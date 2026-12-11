import React from 'react';
import { captureClientException } from '../lib/sentry';

interface ErrorBoundaryState {
  hasError: boolean;
}

/** Root React error boundary providing a clean fallback and privacy-scrubbed telemetry. */
export class AppErrorBoundary extends React.Component<React.PropsWithChildren, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    captureClientException(error, info.componentStack || undefined);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-stroom-ivory text-stroom-black flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-stone-200 bg-white p-8 shadow-sm text-center space-y-4">
            <h1 className="text-xl font-bold tracking-tight">Something went wrong</h1>
            <p className="text-sm text-stone-600">
              STROOM encountered an unexpected rendering issue. Please reload the page to continue.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center justify-center rounded-xl bg-stroom-orange px-5 py-2.5 text-sm font-semibold text-white hover:opacity-95 transition"
            >
              Reload STROOM
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
