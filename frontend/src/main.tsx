import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './app/App';
import { initI18n } from './i18n';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Aedes bootstrap: #root element not found in index.html');
}

void initI18n();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
