// Monta a aplicação React no elemento raiz e carrega o tema visual compartilhado.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/cerrado-theme.css';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  );
}
