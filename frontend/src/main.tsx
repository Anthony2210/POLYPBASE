import React from 'react';
import { createRoot } from 'react-dom/client';

// Establish layer order before importing components with their own stylesheets.
import './styles/index.css';
import App from './AppEntry';
import ErrorBoundary from './components/ErrorBoundary';

const root = document.getElementById('root');

if (root) {
  createRoot(root).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
