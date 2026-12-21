import { Component, type ReactNode } from "react";

interface ApplicationErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
}

interface ApplicationErrorBoundaryState {
  failed: boolean;
}

/** Contains unexpected render failures without exposing exception details or retrying work. */
export class ApplicationErrorBoundary extends Component<ApplicationErrorBoundaryProps, ApplicationErrorBoundaryState> {
  state: ApplicationErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ApplicationErrorBoundaryState {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <main className="dl-error-page min-h-screen px-4 py-12">
        <section aria-labelledby="application-error-title" className="dl-error-card mx-auto max-w-xl rounded-2xl p-8 text-center">
          <p className="text-sm font-semibold uppercase tracking-[0.18em] text-blue-700">DropLink</p>
          <h1 id="application-error-title" className="mt-3 text-2xl font-bold">Something unexpected happened</h1>
          <p role="alert" className="mt-3 text-sm leading-6 text-slate-700">This interface cannot continue safely. Reload the page to start again.</p>
          <button type="button" onClick={this.props.onReload ?? reloadPage} className="mt-6 min-h-11 rounded-lg bg-blue-700 px-5 py-2.5 font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700">Reload page</button>
        </section>
      </main>;
    }
    return this.props.children;
  }
}

function reloadPage(): void {
  window.location.reload();
}

