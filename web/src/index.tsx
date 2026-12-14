import React from 'react';
import { createRoot } from 'react-dom/client';
import { EigenDeskWebApp } from './EigenDeskWebApp';

const mountEl = document.getElementById('root');
if (mountEl) {
  createRoot(mountEl).render(<EigenDeskWebApp />);
}
