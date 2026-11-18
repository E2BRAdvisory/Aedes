import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './app/App';
import { isValidRoomId } from './app/joinParams';
import { matchRoute } from './app/navigation';
import { clavisService } from './app/services';
import { initI18n } from './i18n';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('Aedes bootstrap: #root element not found in index.html');
}

// `#clavis`: read once and removed from the address bar before anything else runs (01 section 4.8)
const bootRoute = matchRoute(window.location.pathname);
const bootRoom = bootRoute.name === 'join' ? (bootRoute.roomId ?? new URLSearchParams(window.location.search).get('room')) : null;
void clavisService.capture(isValidRoomId(bootRoom) ? bootRoom : null);

void initI18n();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
