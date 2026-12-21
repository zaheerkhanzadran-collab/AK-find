import React from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider } from './auth.jsx';
import { Toasts } from './ui.jsx';
import App from './App.jsx';
import './app.css';

const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('akfind-theme') : null;
if (stored === 'light' || stored === 'dark') document.documentElement.dataset.theme = stored;

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
        <Toasts />
      </AuthProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
