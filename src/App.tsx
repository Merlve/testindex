import { useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { softRefreshMediaCaches } from './utils/cacheManager';
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router';
import { useEffect } from 'react';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Category from './pages/Category';
import RecentlyAddedPage from './pages/RecentlyAddedPage';
import DigitalReleasesPage from './pages/DigitalReleasesPage';
import Recommendations from "./pages/Recommendations";
import Details from './pages/Details';
import Admin from './pages/Admin';
import Users from './pages/Users';
import Watchlist from './pages/Watchlist';
import Collection from './pages/Collection';
import CollectionsPage from './pages/CollectionsPage';
import Genre from './pages/Genre';
import GenresList from './pages/GenresList';
import Profile from './pages/Profile';
import PersonDetails from './pages/PersonDetails';
import Layout from './components/Layout';
import AuthProvider, { useAuth } from './context/AuthContext';
import { SnowfallProvider } from './context/SnowfallContext';
import SnowfallOverlay from './components/SnowfallOverlay';
import Bot from './components/Bot';
import { useKeyboardNavigation } from './utils/keyboardNavigation';

function ProtectedRoute({ children, requireAdmin = false }: { children: React.ReactNode, requireAdmin?: boolean }) {
  const { user, token } = useAuth();
  const location = useLocation();
  if (!token) return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}${location.hash}` }} />;
  if (requireAdmin && user !== 'admin') return <Navigate to="/" replace />;
  return <>{children}</>;
}

export default function App() {
  useKeyboardNavigation();
  const queryClient = useQueryClient();

  useEffect(() => {
    const checkVersion = async () => {
      try {
        const res = await axios.get('/api/meta/version?t=' + Date.now());
        if (res.data && res.data.version) {
          const serverVer = String(res.data.version);
          const currentVer = localStorage.getItem('meta_version');
          if (currentVer && currentVer !== serverVer) {
            softRefreshMediaCaches(queryClient);
          }
          localStorage.setItem('meta_version', serverVer);
        }
      } catch (e) {
        // network or server error
      }
    };

    checkVersion();
    const interval = setInterval(checkVersion, 4000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') checkVersion();
    };
    window.addEventListener('focus', checkVersion);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', checkVersion);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [queryClient]);

  useEffect(() => {
    const faviconUrl = import.meta.env.VITE_SITE_FAVICON;
    if (faviconUrl) {
      let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement;
      if (!link) {
        link = document.createElement('link');
        link.rel = 'icon';
        document.getElementsByTagName('head')[0].appendChild(link);
      }
      link.href = faviconUrl;
    }

    const description = import.meta.env.VITE_SITE_DESCRIPTION;
    if (description) {
      let meta = document.querySelector("meta[name='description']") as HTMLMetaElement;
      if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'description';
        document.getElementsByTagName('head')[0].appendChild(meta);
      }
      meta.content = description;
    }
  }, []);

  return (
    <AuthProvider>
      <SnowfallProvider>
        <Router>
          <Routes>
            <Route path="/login" element={<Login />} />
            
            <Route path="/" element={<ProtectedRoute><Layout /></ProtectedRoute>}>
              <Route index element={<Dashboard />} />
              <Route path="category/:name" element={<Category />} />
              <Route path="collection/:id" element={<Collection />} />
              <Route path="genre/:id" element={<Genre />} />
              <Route path="genres" element={<GenresList />} />
              <Route path="collections" element={<CollectionsPage />} />
              <Route path="recently-added" element={<RecentlyAddedPage />} />
              <Route path="digital-releases" element={<DigitalReleasesPage />} />
              <Route path="watchlist" element={<Watchlist />} />
              <Route path="recommendations" element={<Recommendations />} />
              <Route path="profile" element={<Profile />} />
              <Route path="user-details" element={<Profile />} />
              <Route path="person/:id" element={<PersonDetails />} />
              <Route path="actor/:id" element={<PersonDetails />} />
              <Route path="admin" element={<ProtectedRoute requireAdmin><Admin /></ProtectedRoute>} />
              <Route path="users" element={<ProtectedRoute requireAdmin><Users /></ProtectedRoute>} />
              <Route path="home/*" element={<Details />} />
            </Route>
          </Routes>
          <SnowfallOverlay />
          <Bot />
        </Router>
      </SnowfallProvider>
    </AuthProvider>
  );
}
