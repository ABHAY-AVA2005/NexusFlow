import React from 'react';
import { AlertCircle, Home, RefreshCw } from 'lucide-react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = {
      hasError: false,
      error: null
    };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      error
    };
  }

  componentDidCatch(error, errorInfo) {
    if (typeof this.props.onError === 'function') {
      this.props.onError(error, errorInfo);
    } else {
      console.error('[ErrorBoundary] Caught rendering error:', error, errorInfo);
    }
  }

  componentDidUpdate(prevProps) {
    if (this.state.hasError && this.props.resetKey !== prevProps.resetKey) {
      this.setState({ hasError: false, error: null });
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
    if (typeof this.props.onRetry === 'function') {
      this.props.onRetry();
    }
  };

  handleReturnHome = () => {
    this.setState({ hasError: false, error: null });
    if (typeof this.props.onReturnHome === 'function') {
      this.props.onReturnHome();
    }
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const rawMessage = this.state.error?.message || 'An unexpected rendering error occurred.';
    const isChunkError =
      /dynamically imported module|loading chunk|failed to fetch/i.test(rawMessage);

    return (
      <section className="panel" role="alert" style={{ marginTop: 8 }}>
        <div className="state-box">
          <AlertCircle size={32} className="text-danger" style={{ color: 'var(--danger)' }} aria-hidden="true" />
          <h2 className="state-title">
            {this.props.fallbackTitle ||
              (isChunkError ? 'Failed to load page module' : 'Something went wrong while rendering this view')}
          </h2>
          <p className="state-text">
            {isChunkError
              ? 'The application could not download this page bundle. Check your connection or backend/dev server and retry.'
              : rawMessage}
          </p>
          <div className="row-actions" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={this.handleRetry}
            >
              <RefreshCw size={14} />
              Retry
            </button>
            {typeof this.props.onReturnHome === 'function' && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={this.handleReturnHome}
              >
                <Home size={14} />
                Return to Overview
              </button>
            )}
          </div>
        </div>
      </section>
    );
  }
}
