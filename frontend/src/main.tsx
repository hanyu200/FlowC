import { createRoot } from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './index.css';
import './theme.css';
import App from './App';

// Non-input UI is not selectable (see index.css) and should not open Chrome's native menu.
// Keep the browser's Cut / Copy / Paste menu for actual editing surfaces, including CodeMirror.
const NATIVE_MENU_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
document.addEventListener('contextmenu', event => {
  if (event.target instanceof Element && event.target.closest(NATIVE_MENU_SELECTOR)) return;
  event.preventDefault();
}, { capture: true });

createRoot(document.getElementById('root')!).render(<App />);
