import { Component, type ErrorInfo, type ReactNode } from 'react';

import type { Translator } from '../../i18n';
import { PageError } from './PageError';

type Props = {
  /** Changing `resetKey` (for example on navigation) clears any caught error. */
  resetKey: string;
  onGoHome: () => void;
  onRetry?: () => void;
  t: Translator;
  errorLead?: ReactNode;
  children: ReactNode;
};

type State = {
  error: Error | null;
  retryCount: number;
};

/**
 * Route-scoped error boundary mounted inside the application shell so a broken
 * page never replaces the main menu and clears automatically on navigation.
 */
export class RouteErrorBoundary extends Component<Props, State> {
  declare props: Readonly<Props>;

  state: State = { error: null, retryCount: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Unhandled route UI error:', error, info.componentStack);
  }

  componentDidUpdate(prevProps: Readonly<Props>) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.setState((current) => ({
      error: null,
      retryCount: current.retryCount + 1,
    }));
    this.props.onRetry?.();
  };

  private handleGoHome = () => {
    this.setState({ error: null });
    this.props.onGoHome();
  };

  render() {
    if (this.state.error) {
      return (
        <>
          {this.props.errorLead}
          <PageError
            title={this.props.t('pageLoadErrorTitle')}
            message={this.props.t('commonPageErrorText')}
            onRetry={this.handleRetry}
            onGoHome={this.handleGoHome}
            technicalDetails={this.state.error.message}
            t={this.props.t}
          />
        </>
      );
    }

    return (
      <div key={`${this.props.resetKey}:${this.state.retryCount}`}>
        {this.props.children}
      </div>
    );
  }
}
