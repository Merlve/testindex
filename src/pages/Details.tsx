import { softRefreshMediaCaches } from '../utils/cacheManager';
import DetailsSkeleton from "../components/DetailsSkeleton";
import { useEffect, useState, useRef, useMemo, useCallback, memo } from 'react';
import { useParams, useLocation, useNavigate, Link } from 'react-router';
import axios from 'axios';
import { useAuth } from '../context/AuthContext';
import { 
  Play, Download, Copy, ExternalLink, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, 
  X, Edit2, Bookmark, BookmarkCheck, RefreshCw, Check, Film, Tv, MonitorPlay, Sparkles, Loader2, Trash2, Youtube, Eye, EyeOff, User, HardDrive, Search, Folder, Square, CheckSquare, Lock, LogIn, Image as ImageIcon, Type, RotateCcw, AlertCircle, Archive, Subtitles, Home
} from 'lucide-react';
import { motion, AnimatePresence, useMotionValue } from 'motion/react';
import { 
  parseMediaName, 
  extractFileMetadata, 
  formatBytes, 
  formatDuration,
  formatSeasonDisplayName, 
  sortSeasonFolders, 
  getFolderSeasonNum 
} from '../utils/nameParser';
import { getGenresWithIds } from '../utils/genres';
import VideoPlayer from '../components/VideoPlayer';
import ZipDownloadModal from '../components/ZipDownloadModal';
import SearchModal from '../components/SearchModal';
import { useQueryClient } from '@tanstack/react-query';
import { extractDominantColor, BackdropColorPalette, getCachedPalette, setCachedPalette, clearPaletteCache, useIsDarkMode } from '../utils/colorExtractor';
import { markImageLoaded, isImageLoaded } from '../utils/imageCache';

// Helper to identify video files
const isVideoFile = (filename: string) => {
  return /\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|ts|m2ts)$/i.test(filename);
};

// Player Selection Intent Modal Component
function IntentPlayerModal({ 
  item, 
  itemPath, 
  token, 
  config, 
  onClose, 
  onExternalPlay,
  user,
  tmdb,
  tmdbEpisode,
  showToast,
  isTvMedia,
  colorPalette
}: { 
  item: any; 
  itemPath: string; 
  token: string | null; 
  config: any; 
  onClose: () => void; 
  onPlayWeb?: (url: string) => void; 
  onExternalPlay: () => void;
  user?: string | null;
  tmdb?: any;
  tmdbEpisode?: any;
  showToast?: (msg: string) => void;
  isTvMedia?: boolean;
  colorPalette?: BackdropColorPalette | null;
}) {
  const [url, setUrl] = useState(item.url || '');
  const [loading, setLoading] = useState(!item.url);
  const [subLoading, setSubLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [os, setOs] = useState<'unknown' | 'android' | 'ios' | 'macos' | 'windows'>('unknown');

  useEffect(() => {
    if (typeof navigator !== 'undefined') {
      const ua = navigator.userAgent || '';
      const platform = (navigator as any).userAgentData?.platform || navigator.platform || '';
      const maxTouchPoints = navigator.maxTouchPoints || 0;

      const isAppleMobile = /iPad|iPhone|iPod/.test(ua) || ((platform === 'MacIntel' || /Macintosh/i.test(ua)) && maxTouchPoints > 1);
      const isAppleMac = !isAppleMobile && (/Macintosh|MacIntel|MacPPC|Mac68K/.test(platform) || /Mac OS X|macOS/i.test(ua));

      if (isAppleMobile) {
        setOs('ios');
      } else if (isAppleMac) {
        setOs('macos');
      } else if (/android/i.test(ua)) {
        setOs('android');
      } else if (/Win/i.test(platform) || /Windows/i.test(ua)) {
        setOs('windows');
      } else {
        setOs('unknown');
      }
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    if (!url && token) {
      setLoading(true);
      const cleanPath = itemPath.replace(/\/+$/, '');
      axios.post('/api/fs/get', { reqPath: `${cleanPath}/${item.name}` }, { headers: { Authorization: token } })
        .then(res => {
          if (isMounted) {
            if (res.data?.data?.raw_url) setUrl(res.data.data.raw_url);
            else setUrl(`${config.openlistUrl || ''}/d/${cleanPath}/${item.name}`);
          }
        })
        .catch(() => {
          if (isMounted) setUrl(`${config.openlistUrl || ''}/d/${cleanPath}/${item.name}`);
        })
        .finally(() => {
          if (isMounted) setLoading(false);
        });
    } else if (!token && !url) {
      setUrl(`${config.openlistUrl || ''}/d/${itemPath}/${item.name}`);
      setLoading(false);
    }
    return () => { isMounted = false; };
  }, [item.name, itemPath, token, config.openlistUrl, url]);

  const meta = extractFileMetadata(item.name, item.size);

  const copyToClipboard = async () => {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      onExternalPlay();
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      const textArea = document.createElement("textarea");
      textArea.value = url;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      setCopied(true);
      onExternalPlay();
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleDownloadSubtitleModal = async () => {
    if (!token || user === 'guest') {
      if (showToast) showToast('Please sign in to download subtitles');
      return;
    }

    const effectiveTmdbId = tmdb?.id;
    if (!effectiveTmdbId) {
      if (showToast) showToast('Media metadata not loaded yet. Please try again.');
      return;
    }

    setSubLoading(true);
    try {
      const isEp = Boolean(isTvMedia);
      const meta = extractFileMetadata(item.name, item.size);
      const season = meta.seasonNum !== null ? meta.seasonNum : (tmdbEpisode?.season_number ?? 1);
      const epNum = meta.episodeNum !== null ? meta.episodeNum : (tmdbEpisode?.episode_number ?? 1);

      const params = new URLSearchParams({
        tmdb_id: String(effectiveTmdbId),
        type: isEp ? 'episode' : 'movie',
        filename: item.name,
        language: 'en'
      });
      if (isEp) {
        params.append('season', String(season));
        params.append('episode', String(epNum));
      }

      const res = await axios.get(`/api/subtitles/download?${params.toString()}`, {
        headers: {
          Authorization: token,
          'x-user': user || ''
        },
        responseType: 'blob'
      });

      let downloadFilename = '';
      const headerFilename = res.headers['x-subtitle-filename'];
      if (headerFilename) {
        downloadFilename = decodeURIComponent(headerFilename);
      } else {
        const baseName = item.name.replace(/\.[^/.]+$/, '') || item.name;
        downloadFilename = `${baseName}.srt`;
      }

      const remainingHeader = res.headers['x-subtitles-remaining'];
      const remainingInfo = remainingHeader && remainingHeader !== 'unlimited' 
        ? ` (${remainingHeader}/20 left today)` 
        : '';

      const blob = new Blob([res.data], { type: 'application/x-subrip;charset=utf-8' });
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = downloadFilename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);

      if (showToast) {
        showToast(`Subtitle downloaded: ${downloadFilename}${remainingInfo}`);
      }
    } catch (err: any) {
      let errorMsg = 'no subtitles available';
      if (err.response?.status === 429) {
        errorMsg = 'Daily subtitle download limit reached (20/20). Try again tomorrow.';
      } else if (err.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          const json = JSON.parse(text);
          if (json.error) {
            if (/limit|quota/i.test(json.error) || err.response?.status === 429) {
              errorMsg = json.error;
            } else {
              errorMsg = 'no subtitles available';
            }
          }
        } catch {
          errorMsg = 'no subtitles available';
        }
      } else if (err.response?.data?.error) {
        if (/limit|quota/i.test(err.response.data.error) || err.response?.status === 429) {
          errorMsg = err.response.data.error;
        } else {
          errorMsg = 'no subtitles available';
        }
      }
      if (showToast) showToast(errorMsg);
    } finally {
      setSubLoading(false);
    }
  };

  const isDarkMode = useIsDarkMode();

  return (
    <div className="fixed inset-0 z-[110] bg-black/80 backdrop-blur-md flex items-center justify-center p-4" onClick={onClose}>
      <motion.div 
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.95 }}
        className="intent-player-modal-card rounded-2xl sm:rounded-3xl p-5 sm:p-6 max-w-md w-full shadow-2xl relative border transition-colors duration-300"
        style={{
          backgroundColor: 'var(--details-bg, #0b0e14)',
          color: 'var(--details-text-primary, #ffffff)',
          borderColor: 'var(--details-border, rgba(255, 255, 255, 0.15))',
          boxShadow: '0 25px 60px -15px rgba(0, 0, 0, 0.75), 0 0 45px var(--details-glow, rgba(130, 80, 220, 0.20))',
          ...(colorPalette ? {
            '--details-bg': isDarkMode ? colorPalette.darkBlendBg : colorPalette.rawBg,
            '--details-text-primary': isDarkMode ? colorPalette.darkTextPrimary : colorPalette.lightTextPrimary,
            '--details-text-secondary': isDarkMode ? colorPalette.darkTextSecondary : colorPalette.lightTextSecondary,
            '--details-text-muted': isDarkMode ? colorPalette.darkTextMuted : colorPalette.lightTextMuted,
            '--details-surface': isDarkMode ? colorPalette.darkSurface : colorPalette.lightSurface,
            '--details-surface-hover': isDarkMode ? colorPalette.darkSurfaceHover : colorPalette.lightSurfaceHover,
            '--details-border': isDarkMode ? colorPalette.darkBorder : colorPalette.lightBorder,
            '--details-badge-bg': isDarkMode ? colorPalette.darkBadgeBg : colorPalette.lightBadgeBg,
            '--details-badge-border': isDarkMode ? colorPalette.darkBadgeBorder : colorPalette.lightBadgeBorder,
            '--details-glow': isDarkMode ? colorPalette.darkGlow : colorPalette.lightGlow,
            '--details-accent': isDarkMode ? colorPalette.darkAccent : colorPalette.lightAccent,
          } : {})
        } as React.CSSProperties}
      >
        {/* Complete Theme Isolation for Modal */}
        <style>{`
          .intent-player-modal-card {
            background-color: var(--details-bg, #0b0e14) !important;
            color: var(--details-text-primary, #ffffff) !important;
          }
        `}</style>

        <button 
          onClick={onClose} 
          className="absolute top-4 right-4 p-2 rounded-xl transition cursor-pointer border"
          style={{
            backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
            borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
            color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.70))'
          }}
          aria-label="Close"
        >
          <X size={18} />
        </button>

        <div 
          className="flex items-center gap-2 mb-2 font-bold text-xs uppercase tracking-wider"
          style={{ color: 'var(--details-accent, #a855f7)' }}
        >
          <MonitorPlay size={16} /> Choose Player
        </div>

        <h3 
          className="text-base sm:text-lg font-bold pr-8 mb-2 leading-snug break-words"
          style={{ color: 'var(--details-text-primary, #ffffff)' }}
        >
          {item.name}
        </h3>

        <div className="flex flex-wrap items-center gap-1.5 mb-5">
          {meta.resolution && (
            <span 
              className="px-2.5 py-0.5 rounded-md text-[11px] font-extrabold border"
              style={{
                backgroundColor: 'var(--details-badge-bg, rgba(255, 255, 255, 0.08))',
                borderColor: 'var(--details-badge-border, rgba(255, 255, 255, 0.15))',
                color: 'var(--details-accent, #a855f7)'
              }}
            >
              {meta.resolution}
            </span>
          )}
          {meta.codec && (
            <span 
              className="px-2.5 py-0.5 rounded-md text-[11px] font-extrabold border"
              style={{
                backgroundColor: 'var(--details-badge-bg, rgba(255, 255, 255, 0.08))',
                borderColor: 'var(--details-badge-border, rgba(255, 255, 255, 0.15))',
                color: 'var(--details-accent, #a855f7)'
              }}
            >
              {meta.codec}
            </span>
          )}
          {meta.formattedSize && (
            <span 
              className="px-2.5 py-0.5 rounded-md text-[11px] font-extrabold border"
              style={{
                backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.75))'
              }}
            >
              {meta.formattedSize}
            </span>
          )}
          {(() => {
            const rawModalDuration = isTvMedia 
              ? (tmdbEpisode?.runtime || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time[0]) || tmdb?.runtime || item?.duration)
              : (tmdb?.runtime || item?.duration);
            const formattedModalDuration = formatDuration(rawModalDuration);
            if (!formattedModalDuration) return null;
            return (
              <span 
                className="px-2.5 py-0.5 rounded-md text-[11px] font-extrabold border"
                style={{
                  backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                  borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                  color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.75))'
                }}
              >
                {formattedModalDuration}
              </span>
            );
          })()}
        </div>

        {loading ? (
          <div 
            className="text-center py-10 font-medium animate-pulse text-sm"
            style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}
          >
            Fetching playback URL...
          </div>
        ) : (
          <div className="space-y-3">
            <div className={`grid gap-2.5 ${os === 'windows' || os === 'unknown' ? 'grid-cols-1' : 'grid-cols-2'}`}>
              {os === 'ios' && (
                <>
                  <a onClick={() => { onExternalPlay(); }}
                    href={`vlc://${url}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-orange-500/20 text-orange-400 font-bold text-xs flex items-center justify-center shrink-0 border border-orange-500/30">VLC</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>VLC</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>iOS / iPadOS</div>
                    </div>
                  </a>

                  <a onClick={() => { onExternalPlay(); }}
                    href={`infuse://x-callback-url/play?url=${encodeURIComponent(url)}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-blue-500/20 text-blue-400 font-bold text-xs flex items-center justify-center shrink-0 border border-blue-500/30">INF</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>Infuse</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>iOS / iPadOS</div>
                    </div>
                  </a>
                </>
              )}

              {os === 'macos' && (
                <>
                  <a onClick={() => { onExternalPlay(); }}
                    href={`iina://weblink?url=${encodeURIComponent(url)}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-indigo-500/20 text-indigo-400 font-bold text-xs flex items-center justify-center shrink-0 border border-indigo-500/30">IINA</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>IINA Player</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>macOS</div>
                    </div>
                  </a>

                  <a onClick={() => { onExternalPlay(); }}
                    href={`vlc://${url}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-orange-500/20 text-orange-400 font-bold text-xs flex items-center justify-center shrink-0 border border-orange-500/30">VLC</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>VLC</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>macOS</div>
                    </div>
                  </a>
                </>
              )}

              {os === 'android' && (
                <>
                  <a onClick={() => { onExternalPlay(); }}
                    href={`intent://${url.replace(/^https?:\/\//, '')}#Intent;package=is.xyz.mpv;component=is.xyz.mpv/.MPVActivity;action=android.intent.action.VIEW;scheme=${url.startsWith('https') ? 'https' : 'http'};type=video/*;S.title=${encodeURIComponent(item.name)};end;`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div 
                      className="w-8 h-8 rounded-lg font-bold text-xs flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--details-badge-bg, rgba(255, 255, 255, 0.08))',
                        borderColor: 'var(--details-badge-border, rgba(255, 255, 255, 0.15))',
                        color: 'var(--details-accent, #a855f7)'
                      }}
                    >
                      MPV
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>MPV</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>Android</div>
                    </div>
                  </a>

                  <a onClick={() => { onExternalPlay(); }}
                    href={`intent://${url.replace(/^https?:\/\//, '')}#Intent;package=app.gyrolet.mpvrx;component=app.gyrolet.mpvrx/.ui.player.PlayerActivity;action=android.intent.action.VIEW;scheme=${url.startsWith('https') ? 'https' : 'http'};type=video/*;S.title=${encodeURIComponent(item.name)};end;`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div 
                      className="w-8 h-8 rounded-lg font-bold text-xs flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--details-badge-bg, rgba(255, 255, 255, 0.08))',
                        borderColor: 'var(--details-badge-border, rgba(255, 255, 255, 0.15))',
                        color: 'var(--details-accent, #a855f7)'
                      }}
                    >
                      RX
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>mpvRx</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>supports resume</div>
                    </div>
                  </a>

                  <a onClick={() => { onExternalPlay(); }}
                    href={`intent://${url.replace(/^https?:\/\//, '')}#Intent;package=com.playit.videoplayer;action=android.intent.action.VIEW;scheme=${url.startsWith('https') ? 'https' : 'http'};type=video/*;S.title=${encodeURIComponent(item.name)};end;`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div 
                      className="w-8 h-8 rounded-lg font-bold text-[10px] flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--details-badge-bg, rgba(255, 255, 255, 0.08))',
                        borderColor: 'var(--details-badge-border, rgba(255, 255, 255, 0.15))',
                        color: 'var(--details-accent, #a855f7)'
                      }}
                    >
                      PLAY
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>PLAYit</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>supports resume</div>
                    </div>
                  </a>

                  <a onClick={() => { onExternalPlay(); }}
                    href={`intent://${url.replace(/^https?:\/\//, '')}#Intent;action=android.intent.action.VIEW;scheme=${url.startsWith('https') ? 'https' : 'http'};type=video/*;end;`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div 
                      className="w-8 h-8 rounded-lg font-bold text-xs flex items-center justify-center shrink-0 border"
                      style={{
                        backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.08))',
                        borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                        color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.75))'
                      }}
                    >
                      <ExternalLink size={14} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>Other</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>Select player</div>
                    </div>
                  </a>
                </>
              )}

              {os === 'windows' && (
                <>
                  <a onClick={() => { onExternalPlay(); }}
                    href={`potplayer://${url}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-yellow-500/20 text-yellow-400 font-bold text-xs flex items-center justify-center shrink-0 border border-yellow-500/30">POT</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>PotPlayer</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>Windows</div>
                    </div>
                  </a>
                </>
              )}

              {os === 'unknown' && (
                <>
                  <a onClick={() => { onExternalPlay(); }}
                    href={`vlc://${url}`}
                    className="flex items-center gap-2.5 p-3 rounded-xl border transition text-left cursor-pointer min-w-0"
                    style={{
                      backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                      borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                    }}
                  >
                    <div className="w-8 h-8 rounded-lg bg-orange-500/20 text-orange-400 font-bold text-xs flex items-center justify-center shrink-0 border border-orange-500/30">VLC</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold truncate" style={{ color: 'var(--details-text-primary, #ffffff)' }}>VLC</div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}>External App</div>
                    </div>
                  </a>
                </>
              )}
            </div>

            <div className="flex flex-col gap-2 w-full mt-3">
              {/* Download Subtitle Button */}
              <button
                type="button"
                onClick={handleDownloadSubtitleModal}
                disabled={subLoading}
                className="w-full flex items-center justify-center gap-2 p-2.5 rounded-xl text-xs font-semibold transition cursor-pointer disabled:opacity-50 active:scale-95 border"
                style={{
                  backgroundColor: 'var(--details-surface-hover, rgba(255, 255, 255, 0.12))',
                  borderColor: 'var(--details-accent, #9333ea)',
                  borderWidth: '1.5px',
                  color: 'var(--details-text-primary, #ffffff)',
                  boxShadow: '0 2px 10px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.1)',
                }}
              >
                {subLoading ? (
                  <Loader2 size={14} className="animate-spin" style={{ color: 'var(--details-accent)' }} />
                ) : (
                  <Subtitles size={14} style={{ color: 'var(--details-accent)' }} />
                )}
                <span>Download Subtitle (SUB)</span>
              </button>

              {/* Copy Direct Stream URL Button */}
              <button
                type="button"
                onClick={copyToClipboard}
                className="w-full flex items-center justify-center gap-2 p-2.5 rounded-xl border text-xs font-semibold transition cursor-pointer"
                style={
                  copied
                    ? {
                        backgroundColor: 'rgba(16, 185, 129, 0.15)',
                        borderColor: 'rgba(16, 185, 129, 0.35)',
                        color: '#34d399',
                      }
                    : {
                        backgroundColor: 'var(--details-surface, rgba(255, 255, 255, 0.06))',
                        borderColor: 'var(--details-border, rgba(255, 255, 255, 0.12))',
                        color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.75))',
                      }
                }
              >
                {copied ? <Check size={14} className="text-emerald-400" /> : <Copy size={14} />}
                <span>{copied ? 'Direct Link Copied!' : 'Copy Direct Stream URL'}</span>
              </button>
            </div>

            {/* Platform Download Hints */}
            {os === 'android' && (
              <div 
                className="text-[11px] text-center italic mt-2.5 space-y-1"
                style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}
              >
                <p>
                  download mpv-android from{' '}
                  <a 
                    href="https://play.google.com/store/apps/details?id=is.xyz.mpv" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="underline not-italic font-medium"
                    style={{ color: 'var(--details-accent, #a855f7)' }}
                  >
                    play store
                  </a>
                </p>
                <p>
                  download mpvRx{' '}
                  <a 
                    href="https://github.com/Riteshp2001/mpvRx/releases/download/v3.2.0/mpvRx-arm64-v8a-v3.2.0.apk" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    download
                    className="underline not-italic font-medium"
                    style={{ color: 'var(--details-accent, #a855f7)' }}
                  >
                    here
                  </a>
                </p>
                <p>
                  download PLAYit from{' '}
                  <a 
                    href="https://play.google.com/store/apps/details?id=com.playit.videoplayer" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="underline not-italic font-medium"
                    style={{ color: 'var(--details-accent, #a855f7)' }}
                  >
                    play store
                  </a>
                </p>
              </div>
            )}

            {os === 'windows' && (
              <p 
                className="text-[11px] text-center italic mt-2.5"
                style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}
              >
                download Potplayer from{' '}
                <a 
                  href="https://potplayer.tv" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="underline not-italic font-medium"
                  style={{ color: 'var(--details-accent, #a855f7)' }}
                >
                  https://potplayer.tv
                </a>
              </p>
            )}

            {os === 'ios' && (
              <p 
                className="text-[11px] text-center italic mt-2.5"
                style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}
              >
                install{' '}
                <a 
                  href="https://apps.apple.com/app/vlc-media-player/id650377962" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="underline not-italic font-medium text-orange-400"
                >
                  VLC
                </a>{' '}
                or{' '}
                <a 
                  href="https://apps.apple.com/app/infuse-video-player/id1136220934" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="underline not-italic font-medium text-blue-400"
                >
                  infuse
                </a>{' '}
                from the app store
              </p>
            )}

            {os === 'macos' && (
              <p 
                className="text-[11px] text-center italic mt-2.5"
                style={{ color: 'var(--details-text-muted, rgba(255, 255, 255, 0.50))' }}
              >
                install IINA player from{' '}
                <a 
                  href="https://iina.io" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="underline not-italic font-medium"
                  style={{ color: 'var(--details-accent, #a855f7)' }}
                >
                  https://iina.io
                </a>
              </p>
            )}
          </div>
        )}
      </motion.div>
    </div>
  );
}

const FileRowItem = memo(function FileRowItem({ 
  file, 
  itemPath, 
  meta, 
  isWatched, 
  toggleWatched, 
  setIntentModalData, 
  token, 
  config,
  isSelected,
  toggleSelection,
  tmdbEpisode,
  showToast,
  isTvMedia,
  fallbackLandscapePoster,
  user,
  tmdb,
  initialTmdb
}: {
  file: any;
  itemPath: string;
  meta: any;
  isWatched: boolean;
  toggleWatched: (name: string, path: string) => void;
  setIntentModalData: (data: any) => void;
  token: string | null;
  config: any;
  isSelected: boolean;
  toggleSelection: () => void;
  tmdbEpisode?: any;
  showToast?: (msg: string) => void;
  isTvMedia?: boolean;
  fallbackLandscapePoster?: string | null;
  user?: string | null;
  tmdb?: any;
  initialTmdb?: any;
}) {
  const [copied, setCopied] = useState(false);
  const [actionLoading, setActionLoading] = useState<'copy' | 'download' | 'sub' | null>(null);

  // Helper to format TMDB / external image URLs with w300 resolution
  const getThumbnailUrl = (pathOrUrl: string | undefined | null) => {
    if (!pathOrUrl) return null;
    if (pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')) {
      return `/api/image-proxy?url=${encodeURIComponent(pathOrUrl)}`;
    }
    const cleanPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
    return `/api/image-proxy?url=${encodeURIComponent(`https://image.tmdb.org/t/p/w300${cleanPath}`)}`;
  };

  const episodeStillPath = tmdbEpisode?.still_path;
  const primaryThumbUrl = episodeStillPath ? getThumbnailUrl(episodeStillPath) : null;
  const fallbackThumbUrl = fallbackLandscapePoster ? getThumbnailUrl(fallbackLandscapePoster) : null;
  const [thumbSrc, setThumbSrc] = useState<string | null>(primaryThumbUrl || fallbackThumbUrl);

  useEffect(() => {
    setThumbSrc(primaryThumbUrl || fallbackThumbUrl);
  }, [primaryThumbUrl, fallbackThumbUrl]);

  const getUrl = async () => {
    if (file.url) return file.url;
    if (!token) {
      return `${config.openlistUrl || ''}/d/${itemPath}/${file.name}`;
    }
    const cleanPath = itemPath.replace(/\/+$/, '');
    try {
      const res = await axios.post('/api/fs/get', { reqPath: `${cleanPath}/${file.name}` }, { headers: { Authorization: token } });
      if (res.data?.data?.raw_url) return res.data.data.raw_url;
    } catch (e) {
      // ignore
    }
    return `${config.openlistUrl || ''}/d/${cleanPath}/${file.name}`;
  };

  const handleCopy = async () => {
    setActionLoading('copy');
    const targetUrl = await getUrl();
    try {
      await navigator.clipboard.writeText(targetUrl);
      setCopied(true);
      if (showToast) showToast('Link copied');
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      const textArea = document.createElement("textarea");
      textArea.value = targetUrl;
      document.body.appendChild(textArea);
      textArea.select();
      document.execCommand('copy');
      document.body.removeChild(textArea);
      setCopied(true);
      if (showToast) showToast('Link copied');
      setTimeout(() => setCopied(false), 2000);
    }
    setActionLoading(null);
  };

  const handleDownload = async () => {
    setActionLoading('download');
    const targetUrl = await getUrl();
    const a = document.createElement('a');
    a.href = targetUrl;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setActionLoading(null);
  };

  const handleDownloadSubtitle = async () => {
    if (!token || user === 'guest') {
      if (showToast) showToast('Please sign in to download subtitles');
      return;
    }

    const effectiveTmdbId = tmdb?.id || initialTmdb?.id;
    if (!effectiveTmdbId) {
      if (showToast) showToast('Media metadata not loaded yet. Please try again.');
      return;
    }

    setActionLoading('sub');
    try {
      const isEp = Boolean(isTvMedia);
      const season = meta.seasonNum !== null ? meta.seasonNum : (tmdbEpisode?.season_number ?? 1);
      const epNum = meta.episodeNum !== null ? meta.episodeNum : (tmdbEpisode?.episode_number ?? 1);

      const params = new URLSearchParams({
        tmdb_id: String(effectiveTmdbId),
        type: isEp ? 'episode' : 'movie',
        filename: file.name,
        language: 'en'
      });
      if (isEp) {
        params.append('season', String(season));
        params.append('episode', String(epNum));
      }

      const res = await axios.get(`/api/subtitles/download?${params.toString()}`, {
        headers: {
          Authorization: token,
          'x-user': user || ''
        },
        responseType: 'blob'
      });

      // Extract filename from response header or compute
      let downloadFilename = '';
      const headerFilename = res.headers['x-subtitle-filename'];
      if (headerFilename) {
        downloadFilename = decodeURIComponent(headerFilename);
      } else {
        const baseName = file.name.replace(/\.[^/.]+$/, '') || file.name;
        downloadFilename = `${baseName}.srt`;
      }

      // Check daily remaining
      const remainingHeader = res.headers['x-subtitles-remaining'];
      const remainingInfo = remainingHeader && remainingHeader !== 'unlimited' 
        ? ` (${remainingHeader}/20 left today)` 
        : '';

      const blob = new Blob([res.data], { type: 'application/x-subrip;charset=utf-8' });
      const downloadUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = downloadFilename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(downloadUrl);

      if (showToast) {
        showToast(`Subtitle downloaded: ${downloadFilename}${remainingInfo}`);
      }
    } catch (err: any) {
      let errorMsg = 'no subtitles available';
      if (err.response?.status === 429) {
        errorMsg = 'Daily subtitle download limit reached (20/20). Try again tomorrow.';
      } else if (err.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          const json = JSON.parse(text);
          if (json.error) {
            if (/limit|quota/i.test(json.error) || err.response?.status === 429) {
              errorMsg = json.error;
            } else {
              errorMsg = 'no subtitles available';
            }
          }
        } catch {
          errorMsg = 'no subtitles available';
        }
      } else if (err.response?.data?.error) {
        if (/limit|quota/i.test(err.response.data.error) || err.response?.status === 429) {
          errorMsg = err.response.data.error;
        } else {
          errorMsg = 'no subtitles available';
        }
      }
      if (showToast) showToast(errorMsg);
    } finally {
      setActionLoading(null);
    }
  };

  let fallbackTitle = file.name;
  if (!isTvMedia) {
      fallbackTitle = file.name;
  } else if (!tmdbEpisode) {
      if (meta.seasonNum !== null && meta.episodeNum !== null) {
          fallbackTitle = `S${meta.seasonNum.toString().padStart(2, '0')}E${meta.episodeNum.toString().padStart(2, '0')} - Episode ${meta.episodeNum}`;
      } else if (meta.episodeNum !== null) {
          fallbackTitle = `Ep ${meta.episodeNum.toString().padStart(2, '0')} - Episode ${meta.episodeNum}`;
      } else {
          const { cleanName } = parseMediaName(file.name);
          fallbackTitle = cleanName !== 'Unknown' ? cleanName : file.name;
      }
  }

  const epNumberFormatted = isTvMedia 
    ? (tmdbEpisode 
        ? (meta.seasonNum !== null 
            ? `S${meta.seasonNum.toString().padStart(2, '0')}E${tmdbEpisode.episode_number.toString().padStart(2, '0')}` 
            : `Ep ${tmdbEpisode.episode_number}`)
        : (meta.seasonNum !== null && meta.episodeNum !== null 
            ? `S${meta.seasonNum.toString().padStart(2, '0')}E${meta.episodeNum.toString().padStart(2, '0')}` 
            : (meta.episodeNum !== null ? `Ep ${meta.episodeNum}` : null)))
    : null;

  const rawDuration = isTvMedia 
    ? (tmdbEpisode?.runtime || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time[0]) || (Array.isArray(initialTmdb?.episode_run_time) && initialTmdb.episode_run_time[0]) || tmdb?.runtime || initialTmdb?.runtime || file?.duration)
    : (tmdb?.runtime || initialTmdb?.runtime || file?.duration);
  const formattedDuration = formatDuration(rawDuration);

  return (
    <div 
      className={`p-3 sm:p-4 rounded-2xl border transition flex flex-col md:flex-row md:items-center justify-between gap-3 sm:gap-4 ${
        isWatched ? 'opacity-60 hover:opacity-100' : ''
      } ${isSelected ? 'ring-2 ring-purple-500' : ''}`}
      style={{
        backgroundColor: 'var(--details-surface)',
        borderColor: isSelected ? 'var(--details-accent)' : 'var(--details-border)',
      }}
    >
      <div className="flex items-start sm:items-center gap-2.5 sm:gap-3.5 min-w-0 flex-1">
        <button 
          onClick={toggleSelection}
          className="shrink-0 p-1 rounded transition cursor-pointer flex items-center justify-center mt-1 sm:mt-0"
          style={{
            color: isSelected ? 'var(--details-accent)' : 'var(--details-text-muted)'
          }}
          title={isSelected ? "Deselect" : "Select"}
        >
          {isSelected ? <CheckSquare size={19} /> : <Square size={19} />}
        </button>

        {/* Thumbnail on All Devices (Mobile, Tablet, Desktop) - Uses episode still or falls back to show landscape poster for uniform layout & resolution */}
        {(isTvMedia && (thumbSrc || fallbackThumbUrl)) ? (
          <div 
            className="relative shrink-0 rounded-xl overflow-hidden w-24 h-14 sm:w-32 sm:h-16 md:w-36 md:h-20 self-start sm:self-center shadow-sm border"
            style={{ 
              backgroundColor: 'var(--details-surface)',
              borderColor: 'var(--details-border)' 
            }}
          >
            <img 
              src={thumbSrc || fallbackThumbUrl || ''} 
              alt={tmdbEpisode?.name || fallbackTitle || file.name || 'Episode thumbnail'} 
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => {
                if (fallbackThumbUrl && thumbSrc !== fallbackThumbUrl) {
                  setThumbSrc(fallbackThumbUrl);
                }
              }}
              className={`w-full h-full object-cover transition ${isWatched ? 'opacity-50 grayscale hover:grayscale-0 hover:opacity-100' : ''}`}
            />
            {typeof tmdbEpisode?.vote_average === 'number' && tmdbEpisode.vote_average > 0 && (
              <span className="absolute bottom-1 right-1 px-1 py-0.5 bg-black/80 text-amber-400 font-bold text-[9px] sm:text-[10px] rounded leading-none flex items-center gap-0.5">
                ★ {tmdbEpisode.vote_average.toFixed(1)}
              </span>
            )}
          </div>
        ) : null}

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2 flex-wrap">
            <h4 
              className="text-xs sm:text-sm font-semibold break-all break-words whitespace-normal leading-snug transition"
              style={{
                color: isWatched ? 'var(--details-text-muted)' : 'var(--details-text-primary)'
              }}
            >
              {(tmdbEpisode && isTvMedia)
                ? `${epNumberFormatted ? `${epNumberFormatted} • ` : ''}${tmdbEpisode.name || `Episode ${tmdbEpisode.episode_number}`}` 
                : fallbackTitle}
            </h4>
          </div>

          {/* Episode Plot / Overview on all devices */}
          {tmdbEpisode && tmdbEpisode.overview ? (
            <p 
              className="text-[11px] sm:text-xs mt-1 line-clamp-2 leading-relaxed transition"
              style={{ color: 'var(--details-text-muted)' }}
            >
              {tmdbEpisode.overview}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
            {meta.resolution && (
              <span 
                className="px-2 py-0.5 rounded text-[10px] font-extrabold border"
                style={{
                  backgroundColor: 'var(--details-badge-bg)',
                  borderColor: 'var(--details-badge-border)',
                  color: 'var(--details-text-primary)',
                }}
              >
                {meta.resolution}
              </span>
            )}
            {meta.codec && (
              <span 
                className="px-2 py-0.5 rounded text-[10px] font-extrabold border"
                style={{
                  backgroundColor: 'var(--details-badge-bg)',
                  borderColor: 'var(--details-badge-border)',
                  color: 'var(--details-text-secondary)',
                }}
              >
                {meta.codec}
              </span>
            )}
            {meta.formattedSize && (
              <span 
                className="text-[11px] font-medium"
                style={{ color: 'var(--details-text-muted)' }}
              >
                {meta.formattedSize}
              </span>
            )}
            {formattedDuration && (
              <>
                {meta.formattedSize && (
                  <span 
                    className="text-[10px] font-medium opacity-50 select-none"
                    style={{ color: 'var(--details-text-muted)' }}
                  >
                    •
                  </span>
                )}
                <span 
                  className="text-[11px] font-medium"
                  style={{ color: 'var(--details-text-muted)' }}
                >
                  {formattedDuration}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0 self-end md:self-center mt-1 md:mt-0">
        <button 
          onClick={() => toggleWatched(file.name, itemPath)}
          className={`p-2 rounded-xl transition cursor-pointer shrink-0 border ${
            isWatched ? 'bg-green-500/15 text-green-400 border-green-500/30 hover:bg-green-500/25' : ''
          }`}
          style={!isWatched ? {
            backgroundColor: 'var(--details-surface)',
            borderColor: 'var(--details-border)',
            color: 'var(--details-text-secondary)'
          } : undefined}
          title={isWatched ? 'Mark as unwatched' : 'Mark as watched'}
        >
          {isWatched ? <Check size={16} /> : <Eye size={16} />}
        </button>

        {/* SUB Button for downloading movies and shows subtitles */}
        <button
          onClick={handleDownloadSubtitle}
          disabled={actionLoading === 'sub'}
          className="px-2.5 sm:px-3 py-2 rounded-xl font-bold text-xs transition flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 active:scale-95 shadow-sm shrink-0 border"
          style={{
            backgroundColor: 'var(--details-surface)',
            borderColor: 'var(--details-border)',
            color: 'var(--details-text-primary)'
          }}
          title="Download English Subtitles (SUB)"
        >
          {actionLoading === 'sub' ? <Loader2 size={14} className="animate-spin" style={{ color: 'var(--details-accent)' }} /> : <Subtitles size={14} style={{ color: 'var(--details-accent)' }} />}
          <span>SUB</span>
        </button>

        <button
          onClick={handleCopy}
          disabled={actionLoading === 'copy'}
          className="p-2 rounded-xl transition flex items-center justify-center cursor-pointer disabled:opacity-50 border"
          style={{
            backgroundColor: 'var(--details-surface)',
            borderColor: 'var(--details-border)',
            color: 'var(--details-text-secondary)'
          }}
          title="Copy Direct Link"
        >
          {actionLoading === 'copy' ? <Loader2 size={16} className="animate-spin" /> : copied ? <Check size={16} className="text-green-400" /> : <Copy size={16} />}
        </button>

        <button
          onClick={handleDownload}
          disabled={actionLoading === 'download'}
          className="p-2 rounded-xl transition flex items-center justify-center cursor-pointer disabled:opacity-50 border"
          style={{
            backgroundColor: 'var(--details-surface)',
            borderColor: 'var(--details-border)',
            color: 'var(--details-text-secondary)'
          }}
          title="Download File"
        >
          {actionLoading === 'download' ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
        </button>

        <button
          onClick={() => setIntentModalData({ item: file, path: itemPath, tmdbEpisode })}
          className="px-4 py-2 rounded-xl font-semibold text-xs transition flex items-center gap-1.5 shadow-md cursor-pointer hover:scale-[1.02] active:scale-95 border"
          style={{
            backgroundColor: 'var(--details-surface-hover)',
            borderColor: 'var(--details-accent)',
            borderWidth: '1.5px',
            color: 'var(--details-text-primary)',
            boxShadow: '0 2px 10px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.1)',
          }}
        >
          <Play size={14} style={{ color: 'var(--details-accent)' }} fill="currentColor" />
          <span>Play</span>
        </button>
      </div>
    </div>
  );
});

export default function Details() {
  const navigate = useNavigate();
  const location = useLocation();
  const isDarkMode = useIsDarkMode();
  

  const { '*' : paramPath } = useParams();
  const fullPath = paramPath ? `home/${paramPath}` : 'home';
  const pathParts = fullPath ? fullPath.split('/') : [];
  const name = pathParts[pathParts.length - 1] || '';
  const category = (pathParts[1] || '').toUpperCase();
  const isMovieCategory = category === 'MOVIES' || category === 'MOVIE' || /\bmovies?\b/i.test(category);
  const [actualPathOverride, setActualPathOverride] = useState<string | null>(null);

  const { token, user } = useAuth();
  const queryClient = useQueryClient();
  const [config, setConfig] = useState<any>({});

  const passedMetaVer = location.state?.metaVer;
  const currentMetaVer = localStorage.getItem('meta_version') || '1';
  const isStale = passedMetaVer && passedMetaVer !== currentMetaVer;

  const parsed = useMemo(() => parseMediaName(name), [name]);
  const cleanName = parsed.cleanName || name;
  const parsedYear = parsed.year || '';

  const tmdbId = location.state?.item?._jf?.tmdbId || (location.state?.tmdbData?.id ? location.state.tmdbData.id : null);

  const rawOpenlistPath = actualPathOverride || (location.state?.tmdbData?.id ? config?.digitalReleasePaths?.[location.state.tmdbData.id] : null) || location.state?.item?.openlist_path || location.state?.item?.path || fullPath;
  const actualItemOpenlistPath = rawOpenlistPath.startsWith('/') ? rawOpenlistPath : `/${rawOpenlistPath}`;
  const targetFilename = actualItemOpenlistPath.split('/').pop() || '';
  const isVideoTarget = targetFilename && /\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|ts|m2ts)$/i.test(targetFilename);
  const actualFolderOpenlistPath = isVideoTarget 
    ? (actualItemOpenlistPath.substring(0, actualItemOpenlistPath.lastIndexOf('/')) || '/home')
    : actualItemOpenlistPath;
  const actualOpenlistPath = actualItemOpenlistPath;

  const tmdbQueryKey = useMemo(() => 
    ['details-meta', actualItemOpenlistPath, cleanName, category, parsedYear, tmdbId],
    [actualItemOpenlistPath, cleanName, category, parsedYear, tmdbId]
  );

  const isFromWatched = Boolean(
    location.state?.fromWatched || 
    location.state?.item?._dedupeKey || 
    Boolean(location.state?.preselectSeason !== undefined && (location.state?.item?.showName || location.state?.item?._targetName || location.state?.item?.parentPath))
  );

  const prefetchedDetailsMeta = useMemo(() => {
    return queryClient.getQueryData<any>(tmdbQueryKey) ||
           queryClient.getQueryData<any>(['details-meta', actualItemOpenlistPath, cleanName, category, parsedYear, undefined]) ||
           queryClient.getQueryData<any>(['details-meta', actualFolderOpenlistPath, cleanName, category, parsedYear, tmdbId]);
  }, [queryClient, tmdbQueryKey, actualItemOpenlistPath, actualFolderOpenlistPath, cleanName, category, parsedYear, tmdbId]);

  const [hasLoadedAuthoritativeMeta, setHasLoadedAuthoritativeMeta] = useState<boolean>(Boolean(prefetchedDetailsMeta));

  const initialTmdb = useMemo(() => {
    if (isStale) return null;
    // 1. Authoritative prefetched/cached details-meta query for this exact item/path
    if (prefetchedDetailsMeta) return prefetchedDetailsMeta;

    // 2. If navigating from Last Watched, do NOT use location.state.tmdbData as initialTmdb
    // because the watched item may have a different backdrop (e.g. episode still, outdated backdrop)
    // than this details page. Wait for authoritative metadata to load so wrong colors are never applied!
    if (isFromWatched) {
      return null;
    }

    if (location.state?.tmdbData) return location.state.tmdbData;
    const cachedTmdb = queryClient.getQueryData<any>(['tmdb', name, category, location.state?.item?.parentPath]) ||
                       queryClient.getQueryData<any>(['tmdb', name, location.state?.item?.parentPath]) ||
                       queryClient.getQueryData<any>(['tmdb_search', name, location.state?.item?.parent]);
    return cachedTmdb || null;
  }, [isStale, prefetchedDetailsMeta, isFromWatched, location.state?.tmdbData, name, category, location.state?.item, queryClient]);

  const [tmdb, setTmdb] = useState<any>(initialTmdb);
  const [loading, setLoading] = useState(!initialTmdb);
  const hasAttemptedRef = useRef<string | null>(null);

  // Cast & Crew state - deferred to prioritize main page elements first
  const [credits, setCredits] = useState<{ cast: any[]; crew: any[]; created_by?: any[] } | null>(null);
  const [loadingCredits, setLoadingCredits] = useState(false);
  const [showSearchModal, setShowSearchModal] = useState(false);

  // Maximum 5 actors and 1 director (director first)
  const castAndCrew = useMemo(() => {
    if (!credits) return [];

    // Find 1 director (first in crew where job is Director, Directing, or Creator for TV)
    const director = credits.crew?.find(
      (c: any) => c.job === 'Director' || c.department === 'Directing' || c.job === 'Series Director' || c.job === 'Creator'
    ) || (credits.created_by && Array.isArray(credits.created_by) && credits.created_by.length > 0 ? {
      id: credits.created_by[0].id,
      name: credits.created_by[0].name,
      job: 'Creator',
      profile_path: credits.created_by[0].profile_path
    } : null);

    const directorItem = director ? {
      id: director.id,
      name: director.name,
      role: director.job === 'Creator' ? 'Creator' : 'Director',
      profilePath: director.profile_path,
      isDirector: true
    } : null;

    // Up to 5 actors
    const actors = (credits.cast || [])
      .filter((a: any) => !directorItem || a.id !== directorItem.id)
      .slice(0, 5)
      .map((a: any) => ({
        id: a.id,
        name: a.name,
        role: a.character || 'Actor',
        profilePath: a.profile_path,
        isDirector: false
      }));

    return directorItem ? [directorItem, ...actors] : actors;
  }, [credits]);

  const [baseRefresh, setBaseRefresh] = useState(0);
  const [seasonRefresh, setSeasonRefresh] = useState(0);

  const folderFilesQueryKey = useMemo(() => 
    ['details-folder-files', actualFolderOpenlistPath, Boolean(isVideoTarget), targetFilename, baseRefresh],
    [actualFolderOpenlistPath, isVideoTarget, targetFilename, baseRefresh]
  );

  const initialFolderFiles = useMemo(() => {
    return queryClient.getQueryData<any>(folderFilesQueryKey) ||
           (baseRefresh === 0 ? queryClient.getQueryData<any>(['details-folder-files', actualFolderOpenlistPath, Boolean(isVideoTarget), targetFilename, 0]) : null);
  }, [queryClient, folderFilesQueryKey, actualFolderOpenlistPath, isVideoTarget, targetFilename, baseRefresh]);

  const [baseItems, setBaseItems] = useState<any[]>(() => initialFolderFiles?.baseFiles || []);
  const [seasonItems, setSeasonItems] = useState<any[]>(() => 
    initialFolderFiles?.seasonFolders ? sortSeasonFolders(initialFolderFiles.seasonFolders) : []
  );
  const [loadingFiles, setLoadingFiles] = useState(() => !initialFolderFiles && user !== 'guest');
  const [inWatchlist, setInWatchlist] = useState(false);
  const [toast, setToast] = useState('');
  const [showZipModal, setShowZipModal] = useState(false);
  const [isSeasonDropdownOpen, setIsSeasonDropdownOpen] = useState(false);
  const [dropdownPlacement, setDropdownPlacement] = useState<'bottom' | 'top'>('bottom');
  const [maxDropdownHeight, setMaxDropdownHeight] = useState<number>(288);
  const seasonDropdownRef = useRef<HTMLDivElement>(null);
  const seasonButtonRef = useRef<HTMLButtonElement>(null);

  // Dynamically calculate whether the popover should open to the bottom or top
  // so that it never flows below the user device screen
  const updateDropdownPlacement = useCallback(() => {
    const el = seasonButtonRef.current || seasonDropdownRef.current;
    if (!el || typeof window === 'undefined') return;
    const rect = el.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const spaceBelow = viewportHeight - rect.bottom;
    const spaceAbove = rect.top;

    // Desired height for the dropdown menu
    const desiredHeight = 280;

    // If space below is not enough to show the popover comfortably and space above is greater,
    // flow to the top instead of cutting off at the bottom of the device screen
    if (spaceBelow < desiredHeight && spaceAbove > spaceBelow) {
      setDropdownPlacement('top');
      setMaxDropdownHeight(Math.min(288, Math.max(140, spaceAbove - 24)));
    } else {
      setDropdownPlacement('bottom');
      setMaxDropdownHeight(Math.min(288, Math.max(140, spaceBelow - 24)));
    }
  }, []);

  // Close season dropdown on click outside or Escape, and track resize/scroll for positioning
  useEffect(() => {
    if (!isSeasonDropdownOpen) return;
    updateDropdownPlacement();

    const handleClickOutside = (e: MouseEvent) => {
      if (seasonDropdownRef.current && !seasonDropdownRef.current.contains(e.target as Node)) {
        setIsSeasonDropdownOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsSeasonDropdownOpen(false);
      }
    };

    const handleScrollOrResize = () => {
      updateDropdownPlacement();
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleScrollOrResize, { passive: true });
    window.addEventListener('scroll', handleScrollOrResize, { passive: true, capture: true });
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleScrollOrResize);
      window.removeEventListener('scroll', handleScrollOrResize, true);
    };
  }, [isSeasonDropdownOpen, updateDropdownPlacement]);

  const isZipCategory = ['ANIME', 'SERIES', 'KDRAMA'].includes(category) || 
                        ['ANIMES', 'SHOWS', 'KOREAN_DRAMA', 'ASIAN_DRAMA'].includes(category);

  const initialSeasonIdx = useMemo(() => {
    if (!initialFolderFiles?.seasonFolders?.length) return null;
    const sorted = sortSeasonFolders(initialFolderFiles.seasonFolders);
    if (location.state?.preselectSeason) {
      const preSeasonStr = String(location.state.preselectSeason).toLowerCase();
      const preSeasonNum = getFolderSeasonNum(preSeasonStr);
      const matchedIdx = sorted.findIndex((f: any) => {
        if (f.name.toLowerCase() === preSeasonStr) return true;
        const fNum = getFolderSeasonNum(f.name);
        return fNum !== null && preSeasonNum !== null && fNum === preSeasonNum;
      });
      if (matchedIdx !== -1) return matchedIdx;
    }
    return 0;
  }, [initialFolderFiles, location.state?.preselectSeason]);

  const [activeSeasonIndex, setActiveSeasonIndex] = useState<number | null>(initialSeasonIdx);

  const initialEpisodes = useMemo(() => {
    const sorted = initialFolderFiles?.seasonFolders ? sortSeasonFolders(initialFolderFiles.seasonFolders) : [];
    if (initialSeasonIdx === null || !sorted[initialSeasonIdx]) return [];
    const seasonFolder = sorted[initialSeasonIdx];
    const sPath = `${actualFolderOpenlistPath.replace(/^\/+/, '')}/${seasonFolder.name}`;
    return queryClient.getQueryData<any[]>(['details-season-episodes', sPath, 0]) || [];
  }, [initialSeasonIdx, initialFolderFiles, actualFolderOpenlistPath, queryClient]);

  const [currentSeasonEpisodes, setCurrentSeasonEpisodes] = useState<any[]>(initialEpisodes);
  const [loadingSeasonFiles, setLoadingSeasonFiles] = useState(() => 
    initialSeasonIdx !== null && initialEpisodes.length === 0 && user !== 'guest'
  );
  const [tmdbSeasonsData, setTmdbSeasonsData] = useState<Record<number, any>>({});

  useEffect(() => {
    axios.get('/api/config').then(res => {
      if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
        setConfig(res.data);
      }
    });
  }, []);

  // Playing / Modal State
  const [playingUrl, setPlayingUrl] = useState('');
  const [playingItemData, setPlayingItemData] = useState<any>(null);
  const [intentModalData, setIntentModalData] = useState<{ item: any; path: string; tmdbEpisode?: any } | null>(null);

  // Trailer State
  const [showTrailerModal, setShowTrailerModal] = useState(false);
  const [trailerUrl, setTrailerUrl] = useState<string | null>(null);
  const [loadingTrailer, setLoadingTrailer] = useState(false);

  // Metadata Correction, Logo Fix, & Backdrop Image Fix Modal
  const [showMetadataModal, setShowMetadataModal] = useState(false);
  const [modalTab, setModalTab] = useState<'info' | 'logo' | 'image'>('info');
  const [searchTitle, setSearchTitle] = useState('');
  const [customTitle, setCustomTitle] = useState('');
  const [customYear, setCustomYear] = useState('');
  const [savingCustom, setSavingCustom] = useState(false);
  const [searchResults, setSearchResults] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const [manualTmdbId, setManualTmdbId] = useState('');
  const [copiedModalPath, setCopiedModalPath] = useState(false);

  // Logo Fix State
  const [availableLogos, setAvailableLogos] = useState<any[]>([]);
  const [loadingLogos, setLoadingLogos] = useState(false);
  const [selectedLogoPath, setSelectedLogoPath] = useState<string | null>(null);
  const [customLogoInput, setCustomLogoInput] = useState('');
  const [savingLogo, setSavingLogo] = useState(false);
  const [logoSearchQuery, setLogoSearchQuery] = useState('');
  const [searchingLogos, setSearchingLogos] = useState(false);
  const [logoSearchResults, setLogoSearchResults] = useState<any[]>([]);
  const [activeLogoTmdb, setActiveLogoTmdb] = useState<any>(null);

  // Backdrop / Image Fix State
  const [availableBackdrops, setAvailableBackdrops] = useState<any[]>([]);
  const [loadingBackdrops, setLoadingBackdrops] = useState(false);
  const [selectedBackdropPath, setSelectedBackdropPath] = useState<string | null>(null);
  const [customBackdropInput, setCustomBackdropInput] = useState('');
  const [savingBackdrop, setSavingBackdrop] = useState(false);
  const [backdropSearchQuery, setBackdropSearchQuery] = useState('');
  const [searchingBackdrops, setSearchingBackdrops] = useState(false);
  const [backdropSearchResults, setBackdropSearchResults] = useState<any[]>([]);
  const [activeBackdropTmdb, setActiveBackdropTmdb] = useState<any>(null);

  // Dominant color palette state (prioritize backdrop, fallback to poster)
  const initialPalette = useMemo(() => {
    // If navigating from Last Watched and we haven't loaded authoritative details metadata,
    // do NOT use the unverified watched backdrop to extract colors, avoiding wrong color flash!
    if (isFromWatched && !prefetchedDetailsMeta && !hasLoadedAuthoritativeMeta) {
      return null;
    }
    const bg = initialTmdb?.backdrop_path || initialTmdb?.poster_path || (!isFromWatched ? (location.state?.item?.backdrop_path || location.state?.item?.poster_path) : null);
    if (!bg) return null;
    const url = bg.startsWith('http') ? bg : `https://image.tmdb.org/t/p/w1280${bg}`;
    return getCachedPalette(url);
  }, [initialTmdb, location.state, isFromWatched, prefetchedDetailsMeta, hasLoadedAuthoritativeMeta]);

  const [colorPalette, setColorPalette] = useState<BackdropColorPalette | null>(initialPalette);

  // Watched state
  const [watchedItems, setWatchedItems] = useState<any[]>([]);
  const [isPlotExpanded, setIsPlotExpanded] = useState(false);

  const initialLogo = useMemo(() => {
    if (initialTmdb?.custom_logo) {
      return initialTmdb.custom_logo.startsWith('http') ? initialTmdb.custom_logo : `https://image.tmdb.org/t/p/original${initialTmdb.custom_logo}`;
    }
    if (initialTmdb?.logo_path) {
      return initialTmdb.logo_path.startsWith('http') ? initialTmdb.logo_path : `https://image.tmdb.org/t/p/original${initialTmdb.logo_path}`;
    }
    const cachedLogo = queryClient.getQueryData<string>(['details-logo', cleanName, category, parsedYear, tmdbId]);
    return cachedLogo || null;
  }, [initialTmdb, queryClient, cleanName, category, parsedYear, tmdbId]);

  const [logoUrl, setLogoUrl] = useState<string | null>(initialLogo);
  const currentPathRef = useRef(fullPath);



  
  // Batch selection state
  const [selectedFiles, setSelectedFiles] = useState<{file: any, path: string}[]>([]);
  const [batchCopyLoading, setBatchCopyLoading] = useState(false);
  const [batchCopied, setBatchCopied] = useState(false);

  // Clear logo and state on route/file navigation
  useEffect(() => {
    if (currentPathRef.current !== fullPath) {
      currentPathRef.current = fullPath;
      setLogoUrl(null);
      setAvailableLogos([]);
      setActiveLogoTmdb(null);
      setSelectedLogoPath(null);
    }
  }, [fullPath, name]);

  // Page title and metadata updates
  useEffect(() => {
    let cleanName = '';
    let parsedYear = '';
    if (name) {
      const parsed = parseMediaName(name);
      cleanName = parsed.cleanName;
      parsedYear = parsed.year;
    }

    if (tmdb) {
      const mediaTitle = tmdb.title || tmdb.name || cleanName;
      const releaseDate = tmdb.release_date || tmdb.first_air_date || '';
      const releaseYear = (releaseDate || parsedYear || '').substring(0, 4);
      document.title = `${mediaTitle}${releaseYear ? ` (${releaseYear})` : ''} - SHUTTER!`;
    } else if (cleanName) {
      document.title = `${cleanName}${parsedYear ? ` (${parsedYear})` : ''} - SHUTTER!`;
    }

    return () => {
      document.title = "SHUTTER! - Unlimited Movies, Series & Anime";
    };
  }, [tmdb, name]);

  // Determine if media is a TV show, Anime, KDrama, Series, etc.
  const isExplicitTvCategory =
    ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME', 'TV', 'SHOW', 'TV_SHOW', 'ANIMES', 'SHOWS', 'DRAMA', 'CARTOON', 'ANIMATION', 'ASIAN_DRAMA', 'KOREAN_DRAMA', 'DOCUSERIES'].includes(category) ||
    /(series|show|tv|kdrama|adrama|anime|drama|animation|cartoon|serial|docuseries)/i.test(category);
  const isExplicitMovieTmdb =
    tmdb?.media_type === 'movie' ||
    ((Boolean(tmdb?.title) || Boolean(tmdb?.release_date)) && !tmdb?.first_air_date && !tmdb?.seasons && !tmdb?.number_of_seasons);
  const isTvMedia =
    tmdb?.media_type === 'tv' ||
    Boolean(tmdb?.first_air_date) ||
    Boolean(tmdb?.seasons) ||
    Boolean(tmdb?.number_of_seasons) ||
    Boolean(tmdb?.name && !tmdb?.title) ||
    isExplicitTvCategory ||
    (!isMovieCategory && !isExplicitMovieTmdb);

  // Fetch and revalidate TMDB data to ensure latest server overrides (custom titles, logos, etc.) reflect for all users
  useEffect(() => {
    let isMounted = true;
    const parsed = parseMediaName(name);
    const cleanName = parsed.cleanName || name;
    const parsedYear = parsed.year || '';

    const tmdbId = location.state?.item?._jf?.tmdbId || null;
    let url = `/api/meta/search?query=${encodeURIComponent(cleanName)}&type=${category}&year=${parsedYear}&path=${encodeURIComponent(actualOpenlistPath)}&full=true`;
    if (tmdbId) {
        url += `&tmdbId=${tmdbId}`;
    }

    if (!tmdb) {
      setLoading(true);
    }

    axios.get(url)
      .then(res => {
        if (isMounted) {
          setHasLoadedAuthoritativeMeta(true);
          if (res.data && (res.data.poster_path || res.data._overridden || res.data.title || res.data.name || res.data.custom_title || res.data._customTitle)) {
            queryClient.setQueryData(tmdbQueryKey, res.data);
            setTmdb((prev: any) => {
              const incomingIsMovie =
                res.data.media_type === 'movie' ||
                ((Boolean(res.data.title) || Boolean(res.data.release_date)) && !res.data.first_air_date && !res.data.seasons && !res.data.number_of_seasons);
              const incomingIsTv =
                res.data.media_type === 'tv' ||
                Boolean(res.data.first_air_date) ||
                Boolean(res.data.seasons) ||
                Boolean(res.data.number_of_seasons);
              const updated = { ...(prev || {}), ...res.data };
              if (incomingIsMovie) {
                delete updated.first_air_date;
                delete updated.seasons;
                delete updated.number_of_seasons;
                if (!res.data.name) delete updated.name;
              } else if (incomingIsTv) {
                delete updated.release_date;
              }
              const digitalDate = res.data.digital_release_date || prev?.digital_release_date || location.state?.item?.digitalReleaseDate || location.state?.item?.digital_release_date || location.state?.tmdbData?.digital_release_date;
              if (digitalDate) {
                updated.digital_release_date = digitalDate;
              }
              if (!res.data.custom_title && !res.data._customTitle) {
                delete updated.custom_title;
                delete updated._customTitle;
              }
              return updated;
            });
          } else if (!tmdb) {
             // Fallback to search_all if initial search fails
             axios.get(`/api/meta/search_all?query=${encodeURIComponent(cleanName)}&type=${category}&year=${parsedYear}${tmdbId ? `&tmdbId=${tmdbId}` : ''}`)
               .then(fallbackRes => {
                  if (isMounted && fallbackRes.data?.results?.[0]) {
                    const itemFound = fallbackRes.data.results[0];
                    const digitalDate = itemFound.digital_release_date || location.state?.item?.digitalReleaseDate || location.state?.item?.digital_release_date || location.state?.tmdbData?.digital_release_date;
                    if (digitalDate) {
                      itemFound.digital_release_date = digitalDate;
                    }
                    setTmdb(itemFound);
                    if (itemFound.id && (itemFound.media_type === 'tv' || isTvMedia)) {
                      axios.get(`/api/meta/tv_details?tvId=${itemFound.id}`).then(tvRes => {
                        if (isMounted && tvRes.data) {
                          setTmdb((prev: any) => ({ ...prev, ...tvRes.data, status: tvRes.data.status || prev?.status }));
                        }
                      }).catch(() => {});
                    }
                  }
               }).catch(console.error);
          }
        }
      })
      .catch(console.error)
      .finally(() => {
        if (isMounted) {
          setHasLoadedAuthoritativeMeta(true);
          setLoading(false);
        }
      });
    return () => { isMounted = false; };
  }, [fullPath, name, category, actualOpenlistPath]);

  // If TMDB data exists but status is missing for a TV show/anime/kdrama, fetch full TV details
  useEffect(() => {
    let isMounted = true;
    const targetTvId = tmdb?.id || tmdb?.tmdb_id || location.state?.item?._jf?.tmdbId || location.state?.item?.tmdbId;

    if (isTvMedia && (!tmdb?.status || !tmdb?.seasons)) {
      if (targetTvId) {
        axios.get(`/api/meta/tv_details?tvId=${targetTvId}`)
          .then(res => {
            if (res.data) {
              setTmdb((prev: any) => {
                if (!prev) return res.data;
                return {
                  ...prev,
                  status: res.data.status || prev.status,
                  in_production: res.data.in_production !== undefined ? res.data.in_production : prev.in_production,
                  seasons: res.data.seasons || prev.seasons,
                  number_of_seasons: res.data.number_of_seasons || prev.number_of_seasons,
                  number_of_episodes: res.data.number_of_episodes || prev.number_of_episodes,
                  tagline: res.data.tagline || prev.tagline,
                  genres: (prev.genres && prev.genres.length > 0) ? prev.genres : res.data.genres,
                  _synced: true,
                };
              });
            }
          })
          .catch(console.error);
      } else if (name && hasAttemptedRef.current !== name) {
        hasAttemptedRef.current = name;
        const parsed = parseMediaName(name);
        const cleanName = parsed.cleanName || name;
        const parsedYear = parsed.year || '';
        axios.get(`/api/meta/search?query=${encodeURIComponent(cleanName)}&type=${category}&year=${parsedYear}&path=${encodeURIComponent(actualOpenlistPath)}&full=true`)
          .then(res => {
            if (res.data) {
              setTmdb(res.data);
            }
          })
          .catch(console.error);
      }
    }
    return () => { isMounted = false; };
  }, [tmdb?.id, tmdb?.status, isTvMedia, name]);

  // If TMDB data exists for a movie but runtime is missing, fetch full movie details
  useEffect(() => {
    let isMounted = true;
    const targetMovieId = tmdb?.id || tmdb?.tmdb_id || location.state?.item?._jf?.tmdbId || location.state?.item?.tmdbId;

    if (!isTvMedia && targetMovieId && !tmdb?.runtime) {
      axios.get(`/api/meta/movie_details?movieId=${targetMovieId}`)
        .then(res => {
          if (isMounted && res.data && res.data.runtime) {
            setTmdb((prev: any) => ({
              ...(prev || {}),
              runtime: res.data.runtime,
              status: res.data.status || prev?.status,
              tagline: res.data.tagline || prev?.tagline,
              genres: (prev?.genres && prev.genres.length > 0) ? prev.genres : res.data.genres,
            }));
          }
        })
        .catch(() => {});
    }
    return () => { isMounted = false; };
  }, [tmdb?.id, tmdb?.runtime, isTvMedia]);

  // Fetch logo automatically whenever tmdb, name, or category changes
  useEffect(() => {
    let isMounted = true;
    if (!tmdb) {
      setLogoUrl(null);
      return;
    }

    if (tmdb.no_logo) {
      setLogoUrl(null);
      return;
    }

    if (tmdb.custom_logo || tmdb.logo_path) {
      const custom = tmdb.custom_logo || tmdb.logo_path;
      setLogoUrl(custom.startsWith('http') ? custom : `https://image.tmdb.org/t/p/original${custom}`);
      return;
    }

    const tmdbId = tmdb.id || tmdb.tmdb_id || tmdb._jf?.tmdbId || location.state?.item?.tmdbId || location.state?.item?._jf?.tmdbId;
    const isTv = tmdb.media_type === 'tv' || Boolean(tmdb.first_air_date) || Boolean(tmdb.seasons) || Boolean(tmdb.number_of_seasons) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
    const mediaType = isTv ? 'tv' : 'movie';

    if (tmdb.images?.logos && Array.isArray(tmdb.images.logos) && tmdb.images.logos.length > 0) {
      const bestLogo = tmdb.images.logos.find((l: any) => l.iso_639_1 === 'en') || 
                       tmdb.images.logos.find((l: any) => !l.iso_639_1) || 
                       tmdb.images.logos[0];
      if (bestLogo?.file_path) {
        setLogoUrl(bestLogo.file_path.startsWith('http') ? bestLogo.file_path : `https://image.tmdb.org/t/p/original${bestLogo.file_path}`);
        return;
      }
    }

    if (tmdbId) {
      const cachedLogo = queryClient.getQueryData<string>(['details-logo', cleanName, category, parsedYear, tmdbId]);
      if (cachedLogo) {
        setLogoUrl(cachedLogo);
        return;
      }

      axios.get(`/api/meta/images?id=${tmdbId}&type=${mediaType}`)
        .then(res => {
          if (!isMounted) return;
          const logos = res.data?.logos || [];
          if (logos.length > 0) {
            const bestLogo = logos.find((l: any) => l.iso_639_1 === 'en') || 
                             logos.find((l: any) => !l.iso_639_1) || 
                             logos[0];
            if (bestLogo?.file_path) {
              const fullLogo = bestLogo.file_path.startsWith('http') ? bestLogo.file_path : `https://image.tmdb.org/t/p/original${bestLogo.file_path}`;
              setLogoUrl(fullLogo);
              markImageLoaded(fullLogo);
              queryClient.setQueryData(['details-logo', cleanName, category, parsedYear, tmdbId], fullLogo);
            }
          }
        })
        .catch(console.error);
    }
    return () => { isMounted = false; };
  }, [tmdb, category]);

  // Fetch Digital Release Date if missing for movies
  useEffect(() => {
    const isMovie = isMovieCategory || tmdb?.media_type === 'movie' || (!isTvMedia && !tmdb?.first_air_date && tmdb?.release_date);
    if (isMovie && tmdb?.id && !tmdb?.digital_release_date) {
      const digitalFromState = location.state?.item?.digitalReleaseDate || location.state?.item?.digital_release_date || location.state?.tmdbData?.digital_release_date;
      if (digitalFromState) {
        setTmdb((prev: any) => prev ? { ...prev, digital_release_date: digitalFromState } : prev);
      } else {
        axios.get(`/api/meta/release_dates?id=${tmdb.id}`).then(res => {
          if (res.data?.digital_release_date) {
            setTmdb((prev: any) => prev ? { ...prev, digital_release_date: res.data.digital_release_date } : prev);
          }
        }).catch(() => {});
      }
    }
  }, [isMovieCategory, isTvMedia, tmdb?.id, tmdb?.digital_release_date, location.state]);

  // Fetch credits (cast & crew) in a deferred manner to prioritize other critical elements first
  useEffect(() => {
    let isMounted = true;
    const targetId = tmdb?.id || tmdb?.tmdb_id || location.state?.item?.tmdbId || location.state?.item?._jf?.tmdbId;
    if (!targetId) {
      setCredits(null);
      return;
    }

    // Prioritize loading/rendering other elements first: defer fetch until main DOM has settled
    const timer = setTimeout(() => {
      if (!isMounted) return;
      setLoadingCredits(true);
      const searchType = isTvMedia ? 'tv' : (category || 'movie');
      axios.get(`/api/meta/credits?id=${targetId}&type=${encodeURIComponent(searchType)}`)
        .then(res => {
          if (isMounted && res.data) {
            setCredits(res.data);
          }
          if (
            res.data &&
            token &&
            user &&
            user !== 'guest' &&
            actualOpenlistPath &&
            !location.state?.item?._rec
          ) {
            const castEntries = (Array.isArray(res.data.cast) ? res.data.cast : [])
              .filter((a: any) => a && Number.isInteger(Number(a.id)) && Number(a.id) > 0 && a.name)
              .slice(0, 30)
              .map((a: any, idx: number) => ({
                id: Number(a.id),
                name: String(a.name),
                profilePath: a.profile_path || null,
                character: a.character || null,
                department: 'Acting',
                order: typeof a.order === 'number' ? a.order : idx,
              }));

            const directorEntry =
              res.data.crew?.find(
                (c: any) => c.job === 'Director' || c.department === 'Directing' || c.job === 'Series Director' || c.job === 'Creator'
              ) ||
              (Array.isArray(res.data.created_by) && res.data.created_by.length > 0
                ? { ...res.data.created_by[0], job: 'Creator' }
                : null);

            const actorsToSync = [...castEntries];
            if (directorEntry && Number.isInteger(Number(directorEntry.id)) && Number(directorEntry.id) > 0 && directorEntry.name) {
              actorsToSync.push({
                id: Number(directorEntry.id),
                name: String(directorEntry.name),
                profilePath: directorEntry.profile_path || null,
                character: directorEntry.job === 'Creator' ? 'Creator' : 'Director',
                department: 'Directing',
                order: 0,
              });
            }

            if (actorsToSync.length > 0) {
              const mediaTitle =
                tmdb?.custom_title ||
                tmdb?._customTitle ||
                location.state?.item?.customTitle ||
                location.state?.customTitle ||
                tmdb?.title ||
                tmdb?.name ||
                cleanName ||
                name;
              const releaseDateStr = tmdb?.release_date || tmdb?.first_air_date || '';
              const releaseYr = releaseDateStr ? String(releaseDateStr).slice(0, 4) : (parsedYear || null);

              axios
                .post(
                  '/api/actors/sync',
                  {
                    openlistPath: actualOpenlistPath,
                    tmdbId: Number(targetId),
                    mediaType: isTvMedia ? 'tv' : 'movie',
                    title: mediaTitle,
                    posterPath: tmdb?.poster_path || null,
                    releaseYear: releaseYr,
                    category: category || null,
                    actors: actorsToSync,
                  },
                  { headers: { Authorization: token } }
                )
                .catch(() => {});
            }
          }
        })
        .catch(err => {
          console.warn('Credits load notice:', err.message);
        })
        .finally(() => {
          if (isMounted) setLoadingCredits(false);
        });
    }, 300);

    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, [tmdb?.id, tmdb?.tmdb_id, isTvMedia, category, location.state?.item, actualOpenlistPath, token, user]);

  // Check Watchlist status
  useEffect(() => {
    if (user && user !== 'guest' && actualOpenlistPath) {
      axios.get(`/api/watchlist/check?path=${encodeURIComponent(actualOpenlistPath)}`, { headers: { 'x-user': user } })
        .then(res => setInWatchlist(Boolean(res.data?.inWatchlist)))
        .catch(() => setInWatchlist(false));
    }
  }, [user, actualOpenlistPath]);

  // Fetch Watched items
  useEffect(() => {
    if (user && user !== 'guest') {
      axios.get('/api/watched', { headers: { 'x-user': user } })
        .then(res => {
          if (Array.isArray(res.data)) setWatchedItems(res.data);
        })
        .catch(console.error);
    }
  }, [user]);

  // Fetch Folder Files
  useEffect(() => {
    if (user === 'guest') {
      setBaseItems([]);
      setSeasonItems([]);
      setLoadingFiles(false);
      return;
    }
    let isMounted = true;

    // Check cache first
    const cachedFiles = queryClient.getQueryData<any>(folderFilesQueryKey) ||
      (baseRefresh === 0 ? queryClient.getQueryData<any>(['details-folder-files', actualFolderOpenlistPath, Boolean(isVideoTarget), targetFilename, 0]) : null);

    if (cachedFiles && baseRefresh === 0) {
      setBaseItems(cachedFiles.baseFiles || []);
      if (cachedFiles.seasonFolders && cachedFiles.seasonFolders.length > 0) {
        const sortedCached = sortSeasonFolders(cachedFiles.seasonFolders);
        setSeasonItems(sortedCached);
        if (activeSeasonIndex === null) {
          let targetIdx = 0;
          if (location.state?.preselectSeason) {
            const preSeasonStr = String(location.state.preselectSeason).toLowerCase();
            const preSeasonNum = getFolderSeasonNum(preSeasonStr);
            const matchedIdx = sortedCached.findIndex((f: any) => {
              if (f.name.toLowerCase() === preSeasonStr) return true;
              const fNum = getFolderSeasonNum(f.name);
              return fNum !== null && preSeasonNum !== null && fNum === preSeasonNum;
            });
            if (matchedIdx !== -1) targetIdx = matchedIdx;
          }
          setActiveSeasonIndex(targetIdx);
        }
      } else {
        setSeasonItems([]);
      }
      setLoadingFiles(false);
    } else if (baseItems.length === 0 && seasonItems.length === 0) {
      setLoadingFiles(true);
    }

    const cleanPath = actualFolderOpenlistPath.replace(/^\/+/, '');
    
    const payload: any = { reqPath: cleanPath };
    if (baseRefresh > 0) payload.refresh = true;

    axios.post('/api/fs/list', payload, { headers: token ? { Authorization: token } : {} })
      .then(res => {
        if (!isMounted) return;
        const content = res.data?.data?.content || [];
        // If the path itself points to a file, just show the file directly
        if (!Array.isArray(content)) {
            // In case the API returns a single file object instead of an array when querying a file path directly
            const singleFile = res.data?.data;
            if (singleFile && !singleFile.is_dir && isVideoFile(singleFile.name)) {
                // Keep this as fallback, but ideally it should have hit the reqPath logic above
                setBaseItems([singleFile]);
                setSeasonItems([]);
                queryClient.setQueryData(folderFilesQueryKey, { baseFiles: [singleFile], seasonFolders: [] });
                return;
            }
        }
        
        // If content is somehow empty but we have an item passed in state that is a file
        if (content.length === 0 && location.state?.item && !location.state?.item?.is_dir && isVideoFile(location.state?.item?.name)) {
             // Again, do not isolate here, let it remain empty.
        }

        const dirFolders = content.filter((item: any) => item.is_dir);
        let dirFiles = content.filter((item: any) => !item.is_dir && isVideoFile(item.name));

        if (isVideoTarget && targetFilename) {
            const parentLower = actualFolderOpenlistPath.toLowerCase().replace(/^\/+/, '');
            const parentParts = parentLower.split('/').filter(Boolean);
            const targetParsed = parseMediaName(targetFilename);
            const targetClean = (targetParsed.cleanName || '').toLowerCase();
            const hasDistinctMoviesInFolder = dirFiles.some((f: any) => {
              const p = parseMediaName(f.name);
              const c = (p.cleanName || '').toLowerCase();
              return (c && targetClean && c !== targetClean) || (p.year && targetParsed.year && p.year !== targetParsed.year);
            });

            if (parentParts.length <= 2 || hasDistinctMoviesInFolder) {
                dirFiles = dirFiles.filter((f: any) => {
                  if (f.name === targetFilename) return true;
                  if (parentParts.length > 2) {
                    const p = parseMediaName(f.name);
                    return (p.cleanName || '').toLowerCase() === targetClean && (!p.year || !targetParsed.year || p.year === targetParsed.year);
                  }
                  return false;
                });
                dirFolders.length = 0; // Clear folders so they don't show up on a specific movie's details page
            }
        }

        // If we are looking at a path that is actually a file, and Openlist returned its parent dir contents,
        // we just display the parent dir contents so the user can see all files.
        dirFiles.sort((a: any, b: any) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
        setBaseItems(dirFiles);

        if (dirFolders.length > 0) {
          const sortedDirs = sortSeasonFolders(dirFolders);
          setSeasonItems(sortedDirs);
          if (activeSeasonIndex === null) {
            let targetIdx = 0;
            if (location.state?.preselectSeason) {
                const preSeasonStr = String(location.state.preselectSeason).toLowerCase();
                const preSeasonNum = getFolderSeasonNum(preSeasonStr);
                const matchedIdx = sortedDirs.findIndex((f: any) => {
                  if (f.name.toLowerCase() === preSeasonStr) return true;
                  const fNum = getFolderSeasonNum(f.name);
                  return fNum !== null && preSeasonNum !== null && fNum === preSeasonNum;
                });
                if (matchedIdx !== -1) {
                    targetIdx = matchedIdx;
                }
            }
            setActiveSeasonIndex(targetIdx);
          }
          // Cache in TanStack Query
          queryClient.setQueryData(folderFilesQueryKey, { baseFiles: dirFiles, seasonFolders: sortedDirs });
          queryClient.setQueryData(['details-folder-files', actualFolderOpenlistPath, Boolean(isVideoTarget), targetFilename, 0], { baseFiles: dirFiles, seasonFolders: sortedDirs });
        } else {
          setSeasonItems([]);
          queryClient.setQueryData(folderFilesQueryKey, { baseFiles: dirFiles, seasonFolders: [] });
          queryClient.setQueryData(['details-folder-files', actualFolderOpenlistPath, Boolean(isVideoTarget), targetFilename, 0], { baseFiles: dirFiles, seasonFolders: [] });
        }
      })
      .catch(err => {
        console.error('Error fetching folder files:', err);
      })
      .finally(() => {
        if (isMounted) setLoadingFiles(false);
      });

    return () => { isMounted = false; };
  }, [actualFolderOpenlistPath, token, baseRefresh, user, folderFilesQueryKey]);

  // Fetch TMDB Season Data
  useEffect(() => {
    if (!tmdb || !tmdb.id) return;
    if (!isTvMedia) return;

    let isMounted = true;

    const seasonsToFetch = new Set<number>();

    // 1. From active season folder
    if (seasonItems.length > 0 && activeSeasonIndex !== null && seasonItems[activeSeasonIndex]) {
       const folderSeason = getFolderSeasonNum(seasonItems[activeSeasonIndex].name);
       const seasonNum = folderSeason !== null ? folderSeason : (activeSeasonIndex + 1);
       seasonsToFetch.add(seasonNum);
    }

    // 2. From all season folders in seasonItems (prefetch all detected seasons)
    if (seasonItems.length > 0) {
      seasonItems.forEach((folder, idx) => {
        const folderSeason = getFolderSeasonNum(folder.name);
        const sNum = folderSeason !== null ? folderSeason : (idx + 1);
        seasonsToFetch.add(sNum);
      });
    }

    // 3. From baseItems (for shows without folders or inside a specific season folder)
    if (seasonItems.length === 0 && baseItems.length > 0) {
       const folderSeason = getFolderSeasonNum(actualFolderOpenlistPath.split('/').pop() || '');
       if (folderSeason !== null) {
           seasonsToFetch.add(folderSeason);
       }
       baseItems.forEach(item => {
         const meta = extractFileMetadata(item.name, item.size);
         if (meta.seasonNum !== null) {
           seasonsToFetch.add(meta.seasonNum);
         }
       });
       if (seasonsToFetch.size === 0) {
           seasonsToFetch.add(1);
       }
    }

    // 4. From currentSeasonEpisodes (as fallback/additional source)
    if (currentSeasonEpisodes.length > 0) {
       currentSeasonEpisodes.forEach(item => {
         const meta = extractFileMetadata(item.name, item.size);
         if (meta.seasonNum !== null) {
           seasonsToFetch.add(meta.seasonNum);
         } else if (seasonItems[activeSeasonIndex || 0]) {
           const folderSeason = getFolderSeasonNum(seasonItems[activeSeasonIndex || 0].name);
           seasonsToFetch.add(folderSeason !== null ? folderSeason : ((activeSeasonIndex || 0) + 1));
         }
       });
    }

    // 5. If it's a TV show or anime/kdrama, always make sure at least Season 1 is fetched
    if (seasonsToFetch.size === 0) {
      seasonsToFetch.add(1);
    }

    seasonsToFetch.forEach(seasonNum => {
      setTmdbSeasonsData(prev => {
         if (prev[seasonNum] !== undefined) return prev; // Already fetched or loading
         
         const targetTvId = tmdb?.id || tmdb?.tmdb_id || location.state?.item?._jf?.tmdbId || location.state?.item?.tmdbId;
         if (!targetTvId) return prev;

         const cachedSeason = queryClient.getQueryData(['details-tmdb-season', targetTvId, seasonNum]);
         if (cachedSeason) {
            return { ...prev, [seasonNum]: cachedSeason };
         }
         
         // Fetch new season data
         axios.get(`/api/meta/tv_season?tvId=${targetTvId}&season=${seasonNum}`)
           .then(res => {
              if (res.data) {
                 queryClient.setQueryData(['details-tmdb-season', targetTvId, seasonNum], res.data);
                 setTmdbSeasonsData(p => ({ ...p, [seasonNum]: res.data }));
              }
           })
           .catch(() => {});
           
         return { ...prev, [seasonNum]: null };
      });
    });

    return () => { isMounted = false; };
  }, [tmdb, activeSeasonIndex, seasonItems, baseItems, currentSeasonEpisodes, actualFolderOpenlistPath, isTvMedia]);

  // Fetch Season Episodes when active season changes
  useEffect(() => {
    if (user === 'guest' || activeSeasonIndex === null || !seasonItems[activeSeasonIndex]) {
      setCurrentSeasonEpisodes([]);
      setLoadingSeasonFiles(false);
      return;
    }
    let isMounted = true;
    const selectedSeasonFolder = seasonItems[activeSeasonIndex];
    const seasonPath = `${actualFolderOpenlistPath.replace(/^\/+/, '')}/${selectedSeasonFolder.name}`;
    const seasonQueryKey = ['details-season-episodes', seasonPath, seasonRefresh];

    const cachedEpisodes = queryClient.getQueryData<any[]>(seasonQueryKey) ||
      (seasonRefresh === 0 ? queryClient.getQueryData<any[]>(['details-season-episodes', seasonPath, 0]) : null);

    if (cachedEpisodes && seasonRefresh === 0) {
      setCurrentSeasonEpisodes(cachedEpisodes);
      setLoadingSeasonFiles(false);
    } else if (currentSeasonEpisodes.length === 0) {
      setLoadingSeasonFiles(true);
    }

    const payload: any = { reqPath: seasonPath };
    if (seasonRefresh > 0) payload.refresh = true;

    axios.post('/api/fs/list', payload, { headers: token ? { Authorization: token } : {} })
      .then(res => {
        if (!isMounted) return;
        const content = res.data?.data?.content || [];
        const episodes = content.filter((item: any) => !item.is_dir && isVideoFile(item.name));
        episodes.sort((a: any, b: any) => {
          const metaA = extractFileMetadata(a.name, a.size);
          const metaB = extractFileMetadata(b.name, b.size);
          if (metaA.episodeNum !== null && metaB.episodeNum !== null) {
            return metaA.episodeNum - metaB.episodeNum;
          }
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        });
        setCurrentSeasonEpisodes(episodes);
        queryClient.setQueryData(seasonQueryKey, episodes);
        queryClient.setQueryData(['details-season-episodes', seasonPath, 0], episodes);
      })
      .catch(console.error)
      .finally(() => {
        if (isMounted) setLoadingSeasonFiles(false);
      });

    return () => { isMounted = false; };
  }, [activeSeasonIndex, seasonItems, actualFolderOpenlistPath, actualOpenlistPath, token, seasonRefresh, user]);

  const handleRefresh = () => {
    queryClient.invalidateQueries();
    setSeasonRefresh(r => r + 1);
    setBaseRefresh(r => r + 1);
    setToast('Refreshing folder files...');
    setTimeout(() => setToast(''), 2000);
  };

  const handleRefreshRoot = () => {
    queryClient.invalidateQueries();
    setBaseRefresh(r => r + 1);
    setSeasonRefresh(r => r + 1);
    setToast('Refreshing root directory...');
    setTimeout(() => setToast(''), 2000);
  };

  // Toggle Watchlist
  const handleToggleWatchlist = async () => {
    if (!user || user === 'guest') {
      setToast('Sign up for the website plan to use this feature');
      setTimeout(() => setToast(''), 3000);
      return;
    }
    const nextState = !inWatchlist;
    setInWatchlist(nextState);
    try {
      const res = await axios.post('/api/watchlist/toggle', {
        item: {
          path: actualOpenlistPath,
          name,
          tmdbData: tmdb,
          category
        },
        action: nextState ? 'add' : 'remove',
        watchlisted: nextState,
        parentPath: actualOpenlistPath.substring(0, actualOpenlistPath.lastIndexOf('/')) || undefined,
        category,
        tmdbData: tmdb
      }, { headers: { 'x-user': user } });
      if (res.data?.watchlist) {
        queryClient.setQueryData(['watchlist', user], res.data.watchlist);
      }
      queryClient.invalidateQueries({ queryKey: ['watchlist'] });
      setToast(nextState ? 'Added to Watchlist' : 'Removed from Watchlist');
      setTimeout(() => setToast(''), 2500);
    } catch (e) {
      setInWatchlist(!nextState);
      console.error(e);
    }
  };

  // Helper to open YouTube search fallback
  const openYouTubeTrailerSearch = () => {
    const parsed = parseMediaName(name || '');
    const title = tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parsed.cleanName || name || '';
    const releaseDate = tmdb?.release_date || tmdb?.first_air_date || '';
    const year = (releaseDate ? releaseDate.substring(0, 4) : '') || parsed.year || '';
    const searchQuery = [title, year, 'trailer'].filter(Boolean).join(' ');
    const ytUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`;
    
    const link = document.createElement('a');
    link.href = ytUrl;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setToast(`Opening YouTube search: "${searchQuery}"`);
    setTimeout(() => setToast(''), 3000);
  };

  // Watch Trailer Handler
  const handleWatchTrailer = async () => {
    if (!tmdb?.id) {
      openYouTubeTrailerSearch();
      return;
    }
    setLoadingTrailer(true);
    try {
      const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category) ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/videos?id=${tmdb.id}&type=${searchType}`);
      const videos = res.data?.results || [];
      const trailer = videos.find((v: any) => (v.type === 'Trailer' || v.type === 'Teaser') && v.site === 'YouTube') || videos.find((v: any) => v.site === 'YouTube');
      if (trailer?.key) {
        setTrailerUrl(`https://www.youtube.com/embed/${trailer.key}?autoplay=1&rel=0`);
        setShowTrailerModal(true);
      } else {
        openYouTubeTrailerSearch();
      }
    } catch (e) {
      console.error('Error fetching trailer, opening YouTube search:', e);
      openYouTubeTrailerSearch();
    } finally {
      setLoadingTrailer(false);
    }
  };

  // Record that a media item was streamed / played
  const recordWatched = async (itemName: string, itemPath: string, tmdbEpisode?: any) => {
    if (!user || user === 'guest') return;

    const isGenericCat = (s: string) => ['movies', 'series', 'shows', 'anime', 'kdrama', 'adrama', 'tv', 'home'].includes((s || '').toLowerCase().trim());

    const effectiveTmdb = tmdb || location.state?.tmdbData;
    let resolvedShowName = name;
    let resolvedShowPath = actualFolderOpenlistPath;

    const isSeasonFolder = /^(season\s*\d+|s\d+|series\s*\d+|specials)$/i.test(name);
    if (isSeasonFolder && pathParts.length >= 3) {
      resolvedShowName = pathParts[pathParts.length - 2];
      resolvedShowPath = pathParts.slice(0, pathParts.length - 1).join('/');
    }

    if (effectiveTmdb?.custom_title || effectiveTmdb?.title || effectiveTmdb?.name) {
      resolvedShowName = effectiveTmdb.custom_title || effectiveTmdb.title || effectiveTmdb.name;
    }

    const cleanItemPath = (itemPath || '').replace(/^\/+/, '');
    let cleanShowPath = (resolvedShowPath || '').replace(/^\/+/, '');

    // For direct video files in category root (/home/MOVIES/Movie.mkv), preserve the movie item path
    const showParts = cleanShowPath.split('/').filter(Boolean);
    if (showParts.length <= 2) {
      cleanShowPath = cleanItemPath.endsWith(itemName) ? cleanItemPath : `${cleanItemPath}/${itemName}`;
    }

    if (isGenericCat(resolvedShowName)) {
      resolvedShowName = parseMediaName(itemName).cleanName || itemName;
    }

    const recordPayload = {
      name: itemName,
      parentPath: cleanItemPath,
      showName: resolvedShowName,
      showPath: cleanShowPath,
      tmdbData: effectiveTmdb,
      tmdbId: effectiveTmdb?.id
    };

    setWatchedItems(prev => {
      const filtered = prev.filter(i => !(i.name === itemName && (i.parentPath || '').replace(/^\/+/, '') === cleanItemPath));
      return [...filtered, {
        ...recordPayload,
        timestamp: Date.now()
      }];
    });

    try {
      const res = await axios.post('/api/watched/record', recordPayload, { 
        headers: { Authorization: token, 'x-user': user } 
      });
      if (res.data?.success) {
        queryClient.setQueryData(['watched-list', user], res.data.watched || []);
        queryClient.invalidateQueries({ queryKey: ['watched-list', user] });
      }
    } catch (e) {
      console.error('Failed to record watched status', e);
    }
  };

  // Toggle Watched Status for a File
  const toggleWatched = async (itemName: string, itemPath: string) => {
    if (user === 'guest') {
      setToast('Sign up for the website plan to use this feature');
      setTimeout(() => setToast(''), 3000);
      return;
    }

    const isGenericCat = (s: string) => ['movies', 'series', 'shows', 'anime', 'kdrama', 'adrama', 'tv', 'home'].includes((s || '').toLowerCase().trim());

    const effectiveTmdb = tmdb || location.state?.tmdbData;
    let resolvedShowName = name;
    let resolvedShowPath = actualFolderOpenlistPath;

    const isSeasonFolder = /^(season\s*\d+|s\d+|series\s*\d+|specials)$/i.test(name);
    if (isSeasonFolder && pathParts.length >= 3) {
      resolvedShowName = pathParts[pathParts.length - 2];
      resolvedShowPath = pathParts.slice(0, pathParts.length - 1).join('/');
    }

    if (effectiveTmdb?.custom_title || effectiveTmdb?.title || effectiveTmdb?.name) {
      resolvedShowName = effectiveTmdb.custom_title || effectiveTmdb.title || effectiveTmdb.name;
    }

    const cleanItemPath = (itemPath || '').replace(/^\/+/, '');
    let cleanShowPath = (resolvedShowPath || '').replace(/^\/+/, '');

    const showParts = cleanShowPath.split('/').filter(Boolean);
    if (showParts.length <= 2) {
      cleanShowPath = cleanItemPath.endsWith(itemName) ? cleanItemPath : `${cleanItemPath}/${itemName}`;
    }

    if (isGenericCat(resolvedShowName)) {
      resolvedShowName = parseMediaName(itemName).cleanName || itemName;
    }
    
    const isWatched = watchedItems.some(i => i.name === itemName && (i.parentPath || '').replace(/^\/+/, '') === cleanItemPath);
    if (isWatched) {
      setWatchedItems(prev => prev.filter(i => !(i.name === itemName && (i.parentPath || '').replace(/^\/+/, '') === cleanItemPath)));
    } else {
      setWatchedItems(prev => [...prev, { 
        name: itemName, 
        parentPath: cleanItemPath, 
        showName: resolvedShowName,
        showPath: cleanShowPath,
        tmdbData: effectiveTmdb,
        tmdbId: effectiveTmdb?.id,
        timestamp: Date.now()
      }]);
    }
    
    try {
      const res = await axios.post('/api/watched/toggle', { 
        name: itemName, 
        parentPath: cleanItemPath, 
        showName: resolvedShowName,
        showPath: cleanShowPath,
        tmdbData: tmdb,
        tmdbId: tmdb?.id
      }, { headers: { Authorization: token, 'x-user': user } });
      if (res.data?.success) {
        queryClient.setQueryData(['watched-list', user], res.data.watched || []);
        queryClient.invalidateQueries({ queryKey: ['watched-list', user] });
      }
    } catch (e) {
      console.error(e);
    }
  };

  // Search TMDB for Metadata Correction
  const handleSearchTMDB = async () => {
    if (!searchTitle.trim()) return;
    setSearching(true);
    try {
      const searchType = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category) ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/search_all?query=${encodeURIComponent(searchTitle.trim())}&type=${searchType}`);
      setSearchResults(res.data?.results || []);
    } catch (e) {
      console.error(e);
    } finally {
      setSearching(false);
    }
  };

  // Select TMDB Metadata Result
  const handleSelectTMDBResult = async (selected: any) => {
    try {
      const parsed = parseMediaName(name || '');
      const res = await axios.post('/api/meta/override', {
        query: parsed.cleanName,
        type: category,
        year: parsed.year,
        tmdbId: selected.id,
        path: actualOpenlistPath
      }, { headers: { Authorization: token } });
      
      const updatedData = res.data?.data || selected;
      setTmdb(updatedData);
      setShowMetadataModal(false);
      setToast('Metadata updated globally');
      setTimeout(() => setToast(''), 2000);
      const newMetaVer = String(Date.now());
      localStorage.setItem('meta_version', newMetaVer);

      // Immediately synchronize React Query cache across all keys for this specific item and path
      queryClient.setQueryData(tmdbQueryKey, updatedData);
      queryClient.setQueryData(['details-meta', actualItemOpenlistPath, cleanName, category, parsedYear, undefined], updatedData);
      queryClient.setQueryData(['details-meta', actualItemOpenlistPath, cleanName, category, parsedYear, selected.id], updatedData);
      const parentP = location.state?.item?.parentPath || actualFolderOpenlistPath || `/home/${category}`;
      queryClient.setQueryData(['tmdb', name, category, parentP], updatedData);
      queryClient.setQueryData(['tmdb', name, category, parentP, selected?.id], updatedData);
      queryClient.setQueryData(['tmdb', name, category, `/home/${category}`], updatedData);
      queryClient.setQueryData(['tmdb', name, category, `/home/${category}`, selected?.id], updatedData);
      queryClient.setQueriesData(
        {
          queryKey: ['tmdb', name, category],
          predicate: (q) => {
            const qParent = String(q.queryKey[3] || '').replace(/\/+$/, '');
            const normTarget = String(parentP || '').replace(/\/+$/, '');
            return !qParent || qParent === normTarget || qParent === `/home/${category}`;
          },
        },
        updatedData
      );

      try {
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState({
            ...window.history.state,
            usr: {
              ...(window.history.state?.usr || {}),
              tmdbData: updatedData,
              metaVer: newMetaVer,
            }
          }, '');
        }
      } catch (e) {}

      softRefreshMediaCaches(queryClient);
    } catch (e: any) {
      console.error(e);
      setToast('Failed to save metadata globally');
      setTimeout(() => setToast(''), 2000);
    }
  };

  const handleSaveCustomMetadata = async () => {
    if (!customTitle.trim()) return;
    setSavingCustom(true);
    try {
      const parsed = parseMediaName(name || '');
      const res = await axios.post('/api/meta/override', {
        query: parsed.cleanName,
        type: category,
        year: parsed.year,
        customTitle: customTitle.trim(),
        customYear: customYear.trim() || undefined,
        path: actualOpenlistPath,
        currentData: tmdb
      }, { headers: { Authorization: token } });
      
      const updatedData = res.data?.data || { ...(tmdb || {}), title: customTitle.trim(), name: customTitle.trim() };
      setTmdb(updatedData);
      setShowMetadataModal(false);
      setToast('Custom metadata saved');
      setTimeout(() => setToast(''), 2000);
      const newMetaVer = String(Date.now());
      localStorage.setItem('meta_version', newMetaVer);

      // Immediately synchronize React Query cache across all keys for this specific item and path
      queryClient.setQueryData(tmdbQueryKey, updatedData);
      queryClient.setQueryData(['details-meta', actualItemOpenlistPath, cleanName, category, parsedYear, undefined], updatedData);
      const parentP = location.state?.item?.parentPath || actualFolderOpenlistPath || `/home/${category}`;
      queryClient.setQueryData(['tmdb', name, category, parentP], updatedData);
      queryClient.setQueryData(['tmdb', name, category, `/home/${category}`], updatedData);
      queryClient.setQueriesData(
        {
          queryKey: ['tmdb', name, category],
          predicate: (q) => {
            const qParent = String(q.queryKey[3] || '').replace(/\/+$/, '');
            const normTarget = String(parentP || '').replace(/\/+$/, '');
            return !qParent || qParent === normTarget || qParent === `/home/${category}`;
          },
        },
        updatedData
      );

      try {
        if (typeof window !== 'undefined' && window.history?.replaceState) {
          window.history.replaceState({
            ...window.history.state,
            usr: {
              ...(window.history.state?.usr || {}),
              tmdbData: updatedData,
              metaVer: newMetaVer,
            }
          }, '');
        }
      } catch (e) {}

      softRefreshMediaCaches(queryClient);
    } catch (e: any) {
      console.error(e);
      setToast('Failed to save custom metadata');
      setTimeout(() => setToast(''), 2000);
    } finally {
      setSavingCustom(false);
    }
  };

  // Fetch available logos from TMDB by ID and media type
  const fetchAvailableLogos = async (targetId?: number | string, targetType?: string, targetInfo?: any) => {
    const idToUse = targetId || activeLogoTmdb?.id || tmdb?.id || tmdb?.tmdb_id;
    if (!idToUse) {
      if (tmdb?.images?.logos && Array.isArray(tmdb.images.logos)) {
        setAvailableLogos(tmdb.images.logos);
      } else {
        setAvailableLogos([]);
      }
      return;
    }

    if (targetInfo) {
      setActiveLogoTmdb(targetInfo);
    } else if (!activeLogoTmdb && tmdb) {
      setActiveLogoTmdb(tmdb);
    }

    setLoadingLogos(true);
    try {
      const isTv = targetType === 'tv' || targetInfo?.media_type === 'tv' || Boolean(targetInfo?.first_air_date) || tmdb?.media_type === 'tv' || Boolean(tmdb?.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
      const searchType = isTv ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/images?id=${idToUse}&type=${searchType}`);
      const logos = res.data?.logos || [];
      setAvailableLogos(logos);
      if (logos.length > 0 && (selectedLogoPath === null || selectedLogoPath === undefined)) {
        const best = logos.find((l: any) => l.iso_639_1 === 'en') || logos.find((l: any) => !l.iso_639_1) || logos[0];
        if (best?.file_path) {
          setSelectedLogoPath(best.file_path);
        }
      }
    } catch (err) {
      console.error('Error fetching logos:', err);
      if (tmdb?.images?.logos) {
        setAvailableLogos(tmdb.images.logos);
      }
    } finally {
      setLoadingLogos(false);
    }
  };

  // Search for logos using TMDB ID or show/movie title
  const handleSearchLogos = async (overrideQuery?: string) => {
    const query = (overrideQuery !== undefined ? overrideQuery : logoSearchQuery).trim();
    if (!query) return;

    setSearchingLogos(true);
    try {
      const isTv = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
      const searchType = isTv ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/search_all?query=${encodeURIComponent(query)}&type=${category}`);
      const results = res.data?.results || [];
      setLogoSearchResults(results);
      if (results.length > 0) {
        const topResult = results[0];
        setActiveLogoTmdb(topResult);
        const topType = topResult.media_type || (topResult.first_air_date ? 'tv' : 'movie') || searchType;
        await fetchAvailableLogos(topResult.id, topType, topResult);
      } else if (/^\d+$/.test(query)) {
        // Direct TMDB ID fallback if search_all returned nothing
        const info = { id: query, title: `TMDB ID #${query}` };
        setActiveLogoTmdb(info);
        setLogoSearchResults([]);
        await fetchAvailableLogos(query, searchType, info);
      } else {
        setAvailableLogos([]);
        setActiveLogoTmdb(null);
      }
    } catch (err) {
      console.error('Error searching logos:', err);
      setToast('Failed to search TMDB for logos');
      setTimeout(() => setToast(''), 2500);
    } finally {
      setSearchingLogos(false);
    }
  };

  // Save / Override Logo Persistently
  const handleSaveLogo = async (overridePath?: string) => {
    const targetLogo = overridePath !== undefined 
      ? overridePath 
      : (customLogoInput.trim() || (selectedLogoPath !== null ? selectedLogoPath : ''));
      
    setSavingLogo(true);
    try {
      const parsed = parseMediaName(name || '');
      const tmdbIdToSave = activeLogoTmdb?.id || tmdb?.id;
      const res = await axios.post('/api/meta/override', {
        query: parsed.cleanName,
        type: category,
        year: parsed.year,
        tmdbId: tmdbIdToSave || undefined,
        customLogo: targetLogo,
        path: actualOpenlistPath,
        updateLogoOnly: true,
        currentData: tmdb // Pass current data just in case server cache is missing
      }, { headers: { Authorization: token } });

      if (res.data?.data) {
        setTmdb(res.data.data);
      } else {
        setTmdb((prev: any) => ({
          ...prev,
          custom_logo: targetLogo,
          logo_path: targetLogo,
          no_logo: targetLogo === ''
        }));
      }

      if (targetLogo) {
        setLogoUrl(targetLogo.startsWith('http') ? targetLogo : `https://image.tmdb.org/t/p/original${targetLogo}`);
      } else {
        setLogoUrl(null);
      }

      setShowMetadataModal(false);
      setToast(targetLogo ? 'Title logo updated persistently' : 'Logo removed (using text title)');
      setTimeout(() => setToast(''), 2500);
      localStorage.setItem('meta_version', String(Date.now()));
      softRefreshMediaCaches(queryClient);
    } catch (err: any) {
      console.error('Error saving custom logo:', err);
      setToast('Failed to save logo override');
      setTimeout(() => setToast(''), 2500);
    } finally {
      setSavingLogo(false);
    }
  };

  // Fetch available backdrops for TMDB entry (display 5 distinct textless backdrops)
  const fetchAvailableBackdrops = async (targetId?: string | number, targetType?: string, targetInfo?: any) => {
    const idToUse = targetId || activeBackdropTmdb?.id || tmdb?.id;
    if (!idToUse) {
      if (tmdb?.images?.backdrops && Array.isArray(tmdb.images.backdrops)) {
        const textlessOnly = tmdb.images.backdrops.filter((b: any) => !b.iso_639_1 || b.iso_639_1 === 'null' || b.iso_639_1 === 'xx');
        const listToUse = textlessOnly.length > 0 ? textlessOnly : tmdb.images.backdrops;
        setAvailableBackdrops(listToUse.slice(0, 5));
      } else {
        setAvailableBackdrops([]);
      }
      return;
    }

    if (targetInfo) {
      setActiveBackdropTmdb(targetInfo);
    } else if (!activeBackdropTmdb && tmdb) {
      setActiveBackdropTmdb(tmdb);
    }

    setLoadingBackdrops(true);
    try {
      const isTv = targetType === 'tv' || targetInfo?.media_type === 'tv' || Boolean(targetInfo?.first_air_date) || tmdb?.media_type === 'tv' || Boolean(tmdb?.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
      const searchType = isTv ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/images?id=${idToUse}&type=${searchType}&lang=null,en`);
      const rawBackdrops: any[] = res.data?.backdrops || [];
      const uniqueBackdrops: any[] = [];
      const seenPaths = new Set<string>();
      for (const b of rawBackdrops) {
        if (b.file_path && !seenPaths.has(b.file_path)) {
          seenPaths.add(b.file_path);
          uniqueBackdrops.push(b);
        }
      }

      // Filter for textless images (in TMDB, textless backdrops have iso_639_1 === null or 'xx' / undefined)
      const textlessOnly = uniqueBackdrops.filter((b: any) => !b.iso_639_1 || b.iso_639_1 === 'null' || b.iso_639_1 === 'xx');
      
      // If textless backdrops are available, show only textless images (up to 5 choices)
      // Otherwise, fallback to the available backdrops if no textless images exist on TMDB
      const choices = (textlessOnly.length > 0 ? textlessOnly : uniqueBackdrops).slice(0, 5);
      setAvailableBackdrops(choices);

      if (selectedBackdropPath === null || selectedBackdropPath === undefined) {
        const cur = tmdb?.custom_backdrop || tmdb?.backdrop_path;
        if (cur) {
          setSelectedBackdropPath(cur);
        } else if (choices.length > 0) {
          setSelectedBackdropPath(choices[0].file_path);
        }
      }
    } catch (err) {
      console.error('Error fetching backdrops:', err);
      if (tmdb?.images?.backdrops) {
        const textlessOnly = tmdb.images.backdrops.filter((b: any) => !b.iso_639_1 || b.iso_639_1 === 'null' || b.iso_639_1 === 'xx');
        const listToUse = textlessOnly.length > 0 ? textlessOnly : tmdb.images.backdrops;
        setAvailableBackdrops(listToUse.slice(0, 5));
      }
    } finally {
      setLoadingBackdrops(false);
    }
  };

  // Search for backdrops using TMDB ID or show/movie title
  const handleSearchBackdrops = async (overrideQuery?: string) => {
    const query = (overrideQuery !== undefined ? overrideQuery : backdropSearchQuery).trim();
    if (!query) return;

    setSearchingBackdrops(true);
    try {
      const isTv = ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
      const searchType = isTv ? 'tv' : 'movie';
      const res = await axios.get(`/api/meta/search_all?query=${encodeURIComponent(query)}&type=${category}`);
      const results = res.data?.results || [];
      setBackdropSearchResults(results);
      if (results.length > 0) {
        const topResult = results[0];
        setActiveBackdropTmdb(topResult);
        const topType = topResult.media_type || (topResult.first_air_date ? 'tv' : 'movie') || searchType;
        await fetchAvailableBackdrops(topResult.id, topType, topResult);
      } else if (/^\d+$/.test(query)) {
        const info = { id: query, title: `TMDB ID #${query}` };
        setActiveBackdropTmdb(info);
        setBackdropSearchResults([]);
        await fetchAvailableBackdrops(query, searchType, info);
      } else {
        setAvailableBackdrops([]);
        setActiveBackdropTmdb(null);
      }
    } catch (err) {
      console.error('Error searching backdrops:', err);
      setToast('Failed to search TMDB for images');
      setTimeout(() => setToast(''), 2500);
    } finally {
      setSearchingBackdrops(false);
    }
  };

  // Save / Override Backdrop Persistently
  const handleSaveBackdrop = async (overridePath?: string) => {
    const targetBackdrop = overridePath !== undefined 
      ? overridePath 
      : (customBackdropInput.trim() || (selectedBackdropPath !== null ? selectedBackdropPath : ''));
      
    if (!targetBackdrop && targetBackdrop !== '') return;

    setSavingBackdrop(true);
    try {
      const parsed = parseMediaName(name || '');
      const tmdbIdToSave = activeBackdropTmdb?.id || tmdb?.id;
      const res = await axios.post('/api/meta/override', {
        query: parsed.cleanName,
        type: category,
        year: parsed.year,
        tmdbId: tmdbIdToSave || undefined,
        customBackdrop: targetBackdrop,
        path: actualOpenlistPath,
        updateBackdropOnly: true,
        currentData: tmdb
      }, { headers: { Authorization: token } });

      if (res.data?.data) {
        setTmdb(res.data.data);
      } else {
        setTmdb((prev: any) => ({
          ...prev,
          custom_backdrop: targetBackdrop,
          backdrop_path: targetBackdrop
        }));
      }

      // Immediately clear palette cache and extract dominant color from the new backdrop
      clearPaletteCache();
      const newBackdropFullUrl = targetBackdrop.startsWith('http') 
        ? targetBackdrop 
        : `https://image.tmdb.org/t/p/w1280${targetBackdrop}`;
      extractDominantColor(newBackdropFullUrl)
        .then(palette => {
          if (palette) setColorPalette(palette);
        })
        .catch(() => {});

      setShowMetadataModal(false);
      setToast('Backdrop image updated persistently');
      setTimeout(() => setToast(''), 2500);
      localStorage.setItem('meta_version', String(Date.now()));
      softRefreshMediaCaches(queryClient);
    } catch (err: any) {
      console.error('Error saving custom backdrop:', err);
      setToast('Failed to save backdrop override');
      setTimeout(() => setToast(''), 2500);
    } finally {
      setSavingBackdrop(false);
    }
  };

  // Extract Genres
  const genreList = useMemo(() => {
    if (!tmdb) return [];
    if (Array.isArray(tmdb.genres) && tmdb.genres.length > 0) {
      return tmdb.genres.map((g: any) => typeof g === 'string' ? g : g.name).filter(Boolean);
    }
    if (Array.isArray(tmdb.genre_ids) && tmdb.genre_ids.length > 0) {
      return getGenresWithIds(tmdb.genre_ids).map(g => g.name);
    }
    return [];
  }, [tmdb]);

  // Extract Backdrop URL (prioritized)
  const backdropUrl = useMemo(() => {
    // If navigating from Last Watched and we haven't loaded authoritative details metadata,
    // do NOT display the unverified watched card's backdrop to prevent flashing a different image before real backdrop loads
    if (isFromWatched && !prefetchedDetailsMeta && !hasLoadedAuthoritativeMeta) {
      return '';
    }
    const raw = tmdb?.custom_backdrop || tmdb?.backdrop_path || initialTmdb?.custom_backdrop || initialTmdb?.backdrop_path || (!isFromWatched ? (location.state?.item?.custom_backdrop || location.state?.item?.customBackdrop || location.state?.item?.backdrop_path || location.state?.item?.backdropPath) : null);
    if (raw) {
      return raw.startsWith('http') ? raw : `https://image.tmdb.org/t/p/w1280${raw}`;
    }
    // Fallback backdrop to poster if no backdrop exists
    const rawPoster = tmdb?.custom_poster || tmdb?.poster_path || initialTmdb?.custom_poster || initialTmdb?.poster_path || (!isFromWatched ? (location.state?.item?.custom_poster || location.state?.item?.poster_path || location.state?.item?.posterPath) : null);
    if (rawPoster) {
      return rawPoster.startsWith('http') ? rawPoster : `https://image.tmdb.org/t/p/w780${rawPoster}`;
    }
    return '';
  }, [tmdb, initialTmdb, location.state, isFromWatched, prefetchedDetailsMeta, hasLoadedAuthoritativeMeta]);

  // Extract Poster URL
  const posterUrl = useMemo(() => {
    if (isFromWatched && !prefetchedDetailsMeta && !hasLoadedAuthoritativeMeta) {
      return '';
    }
    const raw = tmdb?.custom_poster || tmdb?.poster_path || initialTmdb?.custom_poster || initialTmdb?.poster_path || (!isFromWatched ? (location.state?.item?.custom_poster || location.state?.item?.poster_path || location.state?.item?.posterPath) : null);
    if (raw) {
      return raw.startsWith('http') ? raw : `https://image.tmdb.org/t/p/w780${raw}`;
    }
    return '';
  }, [tmdb, initialTmdb, location.state, isFromWatched, prefetchedDetailsMeta, hasLoadedAuthoritativeMeta]);

  // Dominant color extraction target (Backdrop image first, fallback to poster)
  const colorExtractionUrl = useMemo(() => {
    return backdropUrl || posterUrl || '';
  }, [backdropUrl, posterUrl]);

  // Fallback landscape poster for episodes lacking individual TMDB episode thumbnails
  const fallbackLandscapePoster = useMemo(() => {
    const rawPath = tmdb?.custom_backdrop ||
      tmdb?.backdrop_path || 
      initialTmdb?.custom_backdrop ||
      initialTmdb?.backdrop_path || 
      (!isFromWatched ? (
        location.state?.item?.custom_backdrop ||
        location.state?.item?.customBackdrop ||
        location.state?.item?.backdropPath || 
        location.state?.item?.backdrop_path || 
        location.state?.tmdbData?.custom_backdrop ||
        location.state?.tmdbData?.backdrop_path || 
        location.state?.tmdbData?.backdropPath
      ) : null) || 
      tmdb?.poster_path || 
      initialTmdb?.poster_path || 
      (!isFromWatched ? location.state?.item?.posterPath : null);
    return typeof rawPath === 'string' ? rawPath : null;
  }, [tmdb, initialTmdb, location.state, isFromWatched]);

  // Extract Status Text
  const statusText = useMemo(() => {
    if (tmdb?.status) return tmdb.status;
    if (tmdb?.release_date || tmdb?.first_air_date) return 'Released';
    return 'Available';
  }, [tmdb]);

  // Extract Dominant Color from Media Image (Backdrop first, fallback to Poster)
  useEffect(() => {
    let isMounted = true;
    if (colorExtractionUrl) {
      const cached = getCachedPalette(colorExtractionUrl);
      if (cached) {
        setColorPalette(cached);
        return;
      }
      extractDominantColor(colorExtractionUrl)
        .then(palette => {
          if (isMounted) setColorPalette(palette);
        })
        .catch(() => {
          if (isMounted) setColorPalette(null);
        });
    } else {
      setColorPalette(null);
    }
    return () => { isMounted = false; };
  }, [colorExtractionUrl]);

  // Batch Selection Logic
  const toggleSelectAll = () => {
    const currentList = seasonItems.length > 0 ? currentSeasonEpisodes : baseItems;
    let currentPath = seasonItems.length > 0 && activeSeasonIndex !== null
      ? `${actualFolderOpenlistPath.replace(/^\/+/, '')}/${seasonItems[activeSeasonIndex].name}`
      : actualFolderOpenlistPath.replace(/^\/+/, '');
      
    if (seasonItems.length === 0) {
        // actualFolderOpenlistPath has the directory path, so currentPath is safe to use directly
    }

    const allSelected = currentList.length > 0 && currentList.every(file => 
      selectedFiles.some(s => s.file.name === file.name && s.path === currentPath)
    );

    if (allSelected) {
      setSelectedFiles(prev => prev.filter(s => s.path !== currentPath));
    } else {
      setSelectedFiles(prev => {
        const newSelection = [...prev];
        currentList.forEach(file => {
          if (!newSelection.some(s => s.file.name === file.name && s.path === currentPath)) {
            newSelection.push({ file, path: currentPath });
          }
        });
        return newSelection;
      });
    }
  };

  const toggleSelection = (file: any, path: string) => {
    setSelectedFiles(prev => {
      const exists = prev.find(item => item.file.name === file.name && item.path === path);
      if (exists) {
        return prev.filter(item => !(item.file.name === file.name && item.path === path));
      } else {
        return [...prev, { file, path }];
      }
    });
  };

  const handleBatchCopy = async () => {
    if (selectedFiles.length === 0) return;
    setBatchCopyLoading(true);
    
    try {
      const links = await Promise.all(selectedFiles.map(async ({ file, path }) => {
        if (file.url) return file.url;
        const cleanPath = path.replace(/\/+$/, '');
        if (!token) {
          return `${config.openlistUrl || ''}/d/${cleanPath}/${file.name}`;
        }
        try {
          const res = await axios.post('/api/fs/get', { reqPath: `${cleanPath}/${file.name}` }, { headers: { Authorization: token } });
          if (res.data?.data?.raw_url) return res.data.data.raw_url;
        } catch (e) {
          // ignore
        }
        return `${config.openlistUrl || ''}/d/${cleanPath}/${file.name}`;
      }));

      const targetText = links.join('\n');
      try {
        await navigator.clipboard.writeText(targetText);
      } catch (e) {
        const textArea = document.createElement("textarea");
        textArea.value = targetText;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      setBatchCopied(true);
      setToast('Link copied');
      setTimeout(() => {
        setBatchCopied(false);
        setSelectedFiles([]); // clear selection after copy
        setToast('');
      }, 2000);
    } catch (e) {
      console.error(e);
    }
    setBatchCopyLoading(false);
  };

  const formatTitleCase = (text: string) => {
    if (!text) return '';
    const isAllUpper = text === text.toUpperCase() && text !== text.toLowerCase();
    const normalized = isAllUpper ? text.toLowerCase() : text;
    return normalized.replace(/(?:^|\s|-|\/)\S/g, (c) => c.toUpperCase());
  };

  const releaseYear = (tmdb?.release_date || tmdb?.first_air_date)
    ? String(tmdb.release_date || tmdb.first_air_date).substring(0, 4)
    : (tmdb?.year || parseMediaName(name).year || '');
    
  const tmdbRating = tmdb?.vote_average ? Number(tmdb.vote_average).toFixed(1) : null;
  let tmdbCountry = tmdb?.production_countries?.[0]?.name || '';
  if (!tmdbCountry && tmdb?.origin_country?.[0]) {
    try {
      tmdbCountry = new Intl.DisplayNames(['en'], { type: 'region' }).of(tmdb.origin_country[0]) || tmdb.origin_country[0];
    } catch (e) {
      tmdbCountry = tmdb.origin_country[0];
    }
  }
      
  const metaInfoStr = [
    tmdbRating ? `⭐${tmdbRating}` : null,
    releaseYear,
    tmdbCountry
  ].filter(Boolean).join(' | ');

  const activeBg = colorPalette 
    ? (isDarkMode ? colorPalette.darkBlendBg : colorPalette.rawBg) 
    : (isDarkMode ? '#0b0e14' : '#f8fafc');

  const activeTextPrimary = colorPalette
    ? (isDarkMode ? colorPalette.darkTextPrimary : colorPalette.lightTextPrimary)
    : (isDarkMode ? '#ffffff' : '#0f172a');

  const activeTextSecondary = colorPalette
    ? (isDarkMode ? colorPalette.darkTextSecondary : colorPalette.lightTextSecondary)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.78)' : 'rgba(15, 23, 42, 0.78)');

  const activeTextMuted = colorPalette
    ? (isDarkMode ? colorPalette.darkTextMuted : colorPalette.lightTextMuted)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.52)' : 'rgba(15, 23, 42, 0.58)');

  const activeSurface = colorPalette
    ? (isDarkMode ? colorPalette.darkSurface : colorPalette.lightSurface)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.06)');

  const activeSurfaceHover = colorPalette
    ? (isDarkMode ? colorPalette.darkSurfaceHover : colorPalette.lightSurfaceHover)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.10)');

  const activeBorder = colorPalette
    ? (isDarkMode ? colorPalette.darkBorder : colorPalette.lightBorder)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.12)');

  const activeBadgeBg = colorPalette
    ? (isDarkMode ? colorPalette.darkBadgeBg : colorPalette.lightBadgeBg)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)');

  const activeBadgeBorder = colorPalette
    ? (isDarkMode ? colorPalette.darkBadgeBorder : colorPalette.lightBadgeBorder)
    : (isDarkMode ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.15)');

  const activeAccent = colorPalette
    ? (isDarkMode ? colorPalette.darkAccent : colorPalette.lightAccent)
    : (isDarkMode ? 'rgb(130, 80, 220)' : 'rgb(109, 40, 217)');

  const activeGlow = colorPalette
    ? (isDarkMode ? colorPalette.darkGlow : colorPalette.lightGlow)
    : 'rgba(130, 80, 220, 0.22)';

  const isBackgroundLight = !isDarkMode && (colorPalette ? colorPalette.isLightBgLight : true);

  // Synchronize details page dominant colors to document root so global controls (like ScrollToTopButton) inherit them
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--details-accent', activeAccent);
    root.style.setProperty('--details-glow', activeGlow);
    root.style.setProperty('--details-bg', activeBg);
    root.style.setProperty('--details-border', activeBorder);
    root.style.setProperty('--details-text-primary', activeTextPrimary);
    if (colorPalette?.hex) {
      root.style.setProperty('--details-dominant', colorPalette.hex);
    }
    root.setAttribute('data-details-active', 'true');

    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta && activeBg) {
      themeMeta.setAttribute('content', activeBg);
    }

    return () => {
      root.style.removeProperty('--details-accent');
      root.style.removeProperty('--details-glow');
      root.style.removeProperty('--details-bg');
      root.style.removeProperty('--details-border');
      root.style.removeProperty('--details-text-primary');
      root.style.removeProperty('--details-dominant');
      root.removeAttribute('data-details-active');
      if (themeMeta) {
        themeMeta.setAttribute('content', root.classList.contains('dark') ? '#08080a' : '#fffcf9');
      }
    };
  }, [activeAccent, activeGlow, activeBg, activeBorder, activeTextPrimary, colorPalette?.hex]);

  if (loading) {
    return (
      <div 
        className="details-page-root relative w-full overflow-x-clip min-h-[100dvh]"
        style={{
          backgroundColor: 'var(--details-bg)',
          color: 'var(--details-text-primary)',
          '--details-bg': activeBg,
          '--details-text-primary': activeTextPrimary,
          '--details-accent': activeAccent,
          '--details-glow': activeGlow,
          '--details-border': activeBorder,
          '--details-surface': activeSurface,
        } as React.CSSProperties}
      >
        {/* Floating Top Nav (Always visible on Details page) */}
        <div className="fixed top-4 left-4 md:left-6 z-40 pointer-events-auto">
          <Link
            to="/"
            aria-label="Back to Home"
            title="Home"
            className="flex items-center justify-center w-11 h-11 md:w-12 md:h-12 rounded-full border border-black/10 dark:border-white/10 bg-white/40 dark:bg-black/40 backdrop-blur-xl backdrop-saturate-[180%] shadow-lg transition-all duration-300 hover:scale-105 active:scale-95 text-gray-900 dark:text-white cursor-pointer"
          >
            <Home size={20} className="shrink-0" />
          </Link>
        </div>
        <div className="fixed top-4 right-4 md:right-6 z-40 pointer-events-auto">
          <button
            type="button"
            onClick={() => setShowSearchModal(true)}
            aria-label="Search"
            title="Search"
            className="flex items-center justify-center w-11 h-11 md:w-12 md:h-12 rounded-full border border-black/10 dark:border-white/10 bg-white/40 dark:bg-black/40 backdrop-blur-xl backdrop-saturate-[180%] shadow-lg transition-all duration-300 hover:scale-105 active:scale-95 text-gray-900 dark:text-white cursor-pointer"
          >
            <Search size={20} className="shrink-0" />
          </button>
        </div>
        <DetailsSkeleton />
        {showSearchModal && <SearchModal onClose={() => setShowSearchModal(false)} />}
      </div>
    );
  }

  return (
    <div 
      className="details-page-root w-full overflow-x-clip min-h-[100dvh] pb-24 relative"
      style={{
        backgroundColor: 'var(--details-bg)',
        color: 'var(--details-text-primary)',
        '--details-bg': activeBg,
        '--details-text-primary': activeTextPrimary,
        '--details-text-secondary': activeTextSecondary,
        '--details-text-muted': activeTextMuted,
        '--details-surface': activeSurface,
        '--details-surface-hover': activeSurfaceHover,
        '--details-border': activeBorder,
        '--details-badge-bg': activeBadgeBg,
        '--details-badge-border': activeBadgeBorder,
        '--details-glow': activeGlow,
        '--details-accent': activeAccent,
        // Mode-specific tokens
        '--details-dark-bg': colorPalette ? colorPalette.darkBlendBg : '#0b0e14',
        '--details-light-bg': colorPalette ? colorPalette.rawBg : '#f8fafc',
        // Legacy variables compatibility
        '--page-bg': activeBg,
        '--page-bg-dark': activeBg,
      } as React.CSSProperties}
    >
      {/* Complete Theme Harmony for Details Page */}
      <style>{`
        .details-page-root {
          background-color: var(--details-bg) !important;
          color: var(--details-text-primary) !important;
        }
        .dark .details-page-root {
          background-color: var(--details-bg) !important;
          color: var(--details-text-primary) !important;
        }
        .details-nav-icon-btn {
          background-color: var(--details-surface);
          border: 1px solid var(--details-border);
          color: var(--details-text-primary);
          box-shadow: 0 4px 20px rgba(0, 0, 0, 0.18), inset 0 1px 1px 0 rgba(255, 255, 255, 0.16);
        }
        .details-nav-icon-btn:hover {
          background-color: var(--details-surface-hover);
          border-color: var(--details-accent);
          color: var(--details-accent);
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.25), 0 0 20px var(--details-glow);
        }
      `}</style>

      {/* Top Floating Glass Navigation Icons (Always visible on Details page) */}
      <div className="fixed top-4 left-4 md:left-6 z-40 pointer-events-auto">
        <Link
          to="/"
          aria-label="Back to Home"
          title="Home"
          className="details-nav-icon-btn flex items-center justify-center w-11 h-11 md:w-12 md:h-12 rounded-full backdrop-blur-xl backdrop-saturate-[180%] transition-all duration-300 hover:scale-105 active:scale-95 cursor-pointer"
        >
          <Home size={20} className="shrink-0" />
        </Link>
      </div>

      <div className="fixed top-4 right-4 md:right-6 z-40 pointer-events-auto">
        <button
          type="button"
          onClick={() => setShowSearchModal(true)}
          aria-label="Search"
          title="Search"
          className="details-nav-icon-btn flex items-center justify-center w-11 h-11 md:w-12 md:h-12 rounded-full backdrop-blur-xl backdrop-saturate-[180%] transition-all duration-300 hover:scale-105 active:scale-95 cursor-pointer"
        >
          <Search size={20} className="shrink-0" />
        </button>
      </div>

      {/* Toast Notification */}
      <AnimatePresence>
        {toast && (
          <motion.div 
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            className="fixed bottom-8 left-1/2 -translate-x-1/2 z-[150] px-6 py-3 rounded-2xl shadow-2xl text-sm font-semibold backdrop-blur-md border"
            style={{
              backgroundColor: 'rgba(0,0,0,0.85)',
              color: '#ffffff',
              borderColor: 'rgba(255,255,255,0.2)'
            }}
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Responsive variables for backdrop height on tablet/desktop */}
      <style>{`
        .details-page-root { --backdrop-h: 60vh; }
        @media (min-width: 768px) { .details-page-root { --backdrop-h: 70vh; } }
        @media (max-width: 639px) {
          .details-mobile-backdrop-img {
            -webkit-mask-image: linear-gradient(to bottom, black 82%, transparent 100%);
            mask-image: linear-gradient(to bottom, black 82%, transparent 100%);
          }
        }
      `}</style>

      {/* Placeholder to push content down into normal flow on tablet/desktop */}
      <div className="hidden sm:block w-full h-[var(--backdrop-h)] pointer-events-none" />

      {/* Hero Backdrop Container */}
      <div 
        className="relative w-full min-h-[67.5vw] sm:min-h-0 sm:absolute sm:top-0 sm:inset-x-0 sm:h-[var(--backdrop-h)] overflow-hidden z-0 pointer-events-none flex items-start justify-center sm:block"
        style={{ backgroundColor: 'var(--details-bg)' }}
      >
        <div className="relative w-full h-full min-h-[67.5vw] sm:min-h-0 sm:absolute sm:inset-0 flex items-start justify-center sm:block overflow-hidden">
          {(backdropUrl || posterUrl) && (
            <>
              {/* Mobile ambient fill so expanding the backdrop area by 20% blends seamlessly with zero cropping */}
              <img 
                src={backdropUrl || posterUrl} 
                alt=""
                aria-hidden="true"
                className="sm:hidden absolute inset-0 w-full h-full object-cover object-center blur-xl opacity-55 scale-110 pointer-events-none"
                onError={(e) => {
                  const currentSrc = (e.currentTarget as HTMLImageElement).src;
                  const target = backdropUrl || posterUrl;
                  if (target && (target.startsWith('http://') || target.startsWith('https://')) && !currentSrc.includes('/api/image-proxy')) {
                    (e.currentTarget as HTMLImageElement).src = `/api/image-proxy?url=${encodeURIComponent(target)}`;
                  }
                }}
              />
              <img 
                src={backdropUrl || posterUrl} 
                alt={tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || name} 
                className="details-mobile-backdrop-img relative z-[1] w-full h-auto block sm:static sm:z-auto sm:h-full sm:object-cover sm:object-top opacity-90 sm:opacity-85 sm:scale-[1.01] pointer-events-none transition-opacity duration-700"
                onError={(e) => {
                  const currentSrc = (e.currentTarget as HTMLImageElement).src;
                  const target = backdropUrl || posterUrl;
                  if (target && (target.startsWith('http://') || target.startsWith('https://')) && !currentSrc.includes('/api/image-proxy')) {
                    (e.currentTarget as HTMLImageElement).src = `/api/image-proxy?url=${encodeURIComponent(target)}`;
                  }
                }}
              />
            </>
          )}

          {/* Seamless blend overlay into the solid adaptive background */}
          <div 
            className="absolute inset-x-0 top-0 -bottom-px z-[2] pointer-events-none transition-colors duration-700" 
            style={{
              background: isDarkMode
                ? `linear-gradient(to bottom, transparent 35%, rgba(0,0,0,0.45) 70%, var(--details-bg) 100%)`
                : `linear-gradient(to bottom, transparent 40%, var(--details-bg) 100%)`
            }}
          />

          {/* Dynamic hue tint layer to harmonize artwork into the solid tone */}
          {colorPalette && (
            <div 
              className="absolute inset-0 z-[2] pointer-events-none transition-opacity duration-700"
              style={{
                opacity: isDarkMode ? 0.40 : 0.20,
                background: `linear-gradient(to bottom, transparent 55%, var(--details-bg) 100%)`,
              }}
            />
          )}
          
          {/* Top scrim for clear readability under top floating navigation pills */}
          <div 
            className="absolute top-0 left-0 right-0 h-20 sm:h-32 pointer-events-none z-10 transition-opacity duration-700"
            style={{
              background: isDarkMode
                ? 'linear-gradient(to bottom, rgba(0,0,0,0.6) 0%, transparent 100%)'
                : 'linear-gradient(to bottom, rgba(0,0,0,0.2) 0%, transparent 100%)'
            }}
          />
        </div>
      </div>

      {/* Content Section positioned below the backdrop with slight overlap */}
      <div className="relative z-20 flex flex-col items-center max-w-4xl mx-auto space-y-5 px-4 sm:px-8 -mt-[19vw] sm:-mt-32 text-center">
        {/* Title or Logo and Subtitle Year */}
        <div className="flex flex-col items-center">
          {logoUrl ? (
            <img 
              src={logoUrl} 
              alt={tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parseMediaName(name).cleanName} 
              className="h-20 sm:h-24 md:h-32 object-contain drop-shadow-md"
              onError={() => setLogoUrl(null)}
            />
          ) : (
            <h1 
              className="text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-black tracking-tight leading-tight"
              style={{ color: 'var(--details-text-primary)' }}
            >
              {formatTitleCase(tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parseMediaName(name).cleanName)}
            </h1>
          )}

          {/* Release Year & Meta Info */}
          {metaInfoStr && (
            <span 
              className="mt-3 px-4 py-1.5 rounded-full text-[10px] sm:text-[11px] font-bold tracking-wider shadow-sm"
              style={{
                backgroundColor: 'var(--details-badge-bg)',
                borderColor: 'var(--details-badge-border)',
                borderWidth: '1.5px',
                color: 'var(--details-text-primary)',
              }}
            >
              {metaInfoStr}
            </span>
          )}
        </div>

        {/* Genres Row */}
        {genreList.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-2 mb-3">
            {genreList.map((genre, idx) => (
              <span 
                key={idx} 
                className="px-4 py-1.5 rounded-full text-xs font-bold tracking-wide shadow-sm"
                style={{
                  backgroundColor: 'var(--details-badge-bg)',
                  borderColor: 'var(--details-badge-border)',
                  borderWidth: '1.5px',
                  color: 'var(--details-text-primary)',
                }}
              >
                {genre}
              </span>
            ))}
          </div>
        )}

        {/* TV Show / Movie Status */}
        {(() => {
          if (!tmdb?.status) return null;
          const s = String(tmdb.status).trim().toLowerCase();
          let label = tmdb.status;
          let badgeClass = isBackgroundLight
            ? 'bg-black/10 text-slate-950 border-slate-700/35 font-extrabold'
            : 'bg-gray-500/15 text-gray-300 border-gray-500/30 font-bold';

          if (s === 'returning series' || s === 'in production' || s === 'planned' || s === 'pilot' || s === 'ongoing' || s === 'continuing') {
            label = (s === 'returning series' || s === 'in production' || s === 'pilot' || s === 'planned' || s === 'ongoing' || s === 'continuing') ? 'Continuing' : (tmdb.status.charAt(0).toUpperCase() + tmdb.status.slice(1));
            badgeClass = isBackgroundLight
              ? 'bg-emerald-600/15 text-emerald-950 border-emerald-700/40 font-extrabold'
              : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30 font-bold';
          } else if (s === 'ended' || s === 'complete' || s === 'completed') {
            label = 'Ended';
            badgeClass = isBackgroundLight
              ? 'bg-blue-600/15 text-blue-950 border-blue-700/40 font-extrabold'
              : 'bg-blue-500/15 text-blue-300 border-blue-500/30 font-bold';
          } else if (s === 'canceled' || s === 'cancelled') {
            label = 'Canceled';
            badgeClass = isBackgroundLight
              ? 'bg-red-600/15 text-red-950 border-red-700/40 font-extrabold'
              : 'bg-red-500/15 text-red-300 border-red-500/30 font-bold';
          } else {
            label = tmdb.status.charAt(0).toUpperCase() + tmdb.status.slice(1);
          }

          return (
            <div className="flex flex-wrap items-center justify-center gap-2 mb-4">
              <span className={`px-3.5 py-1 rounded-full border text-[10px] uppercase tracking-wider shadow-sm ${badgeClass}`}>
                {label}
              </span>
            </div>
          );
        })()}

        {/* Digital Release Date Badge */}
        {(() => {
          const effectiveDigitalDate = tmdb?.digital_release_date || location.state?.item?.digitalReleaseDate || location.state?.item?.digital_release_date || location.state?.tmdbData?.digital_release_date;
          if (!effectiveDigitalDate) return null;
          const dateStr = effectiveDigitalDate.includes('T') ? effectiveDigitalDate : `${effectiveDigitalDate}T00:00:00`;
          const d = new Date(dateStr);
          const formatted = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
          const digitalBadgeClass = isBackgroundLight
            ? 'bg-blue-600/15 text-blue-950 border-blue-700/40 font-extrabold'
            : 'bg-blue-500/15 text-blue-300 border-blue-500/30 font-bold';
          return (
            <div className="flex flex-wrap items-center justify-center gap-2 mb-3">
              <span className={`px-3.5 py-1 rounded-full border text-[10px] uppercase tracking-wider shadow-sm ${digitalBadgeClass}`}>
                Digital Release: {formatted}
              </span>
            </div>
          );
        })()}

        {/* Action Buttons Row */}
        <div className="flex flex-wrap items-center justify-center pt-1 mb-2">
          <div 
            className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-2 sm:py-2.5 rounded-full shadow-lg border"
            style={{
              backgroundColor: 'var(--details-surface)',
              borderColor: 'var(--details-border)',
            }}
          >
            <button
              onClick={handleToggleWatchlist}
              title={inWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}
              className="p-2.5 sm:p-3 rounded-full active:scale-95 transition flex items-center justify-center cursor-pointer border"
              style={{
                backgroundColor: 'var(--details-surface)',
                borderColor: 'var(--details-border)',
                color: 'var(--details-text-primary)',
              }}
            >
              {inWatchlist ? (
                <BookmarkCheck size={20} className="text-purple-400" />
              ) : (
                <Bookmark size={20} />
              )}
            </button>

            <button
              onClick={handleWatchTrailer}
              disabled={loadingTrailer}
              title="Watch Trailer on YouTube"
              className="p-2.5 sm:p-3 rounded-full bg-red-600/15 hover:bg-red-600/25 active:scale-95 text-red-400 transition flex items-center justify-center cursor-pointer disabled:opacity-50 border border-red-500/25"
            >
              {loadingTrailer ? (
                <Loader2 size={20} className="animate-spin text-red-400" />
              ) : (
                <Youtube size={20} className="text-red-400" />
              )}
            </button>

            {user && user !== 'guest' && (
              <button
                onClick={handleRefreshRoot}
                disabled={loadingFiles}
                title="Refresh Root Directory"
                className="p-2.5 sm:p-3 rounded-full active:scale-95 transition flex items-center justify-center cursor-pointer disabled:opacity-50 border"
                style={{
                  backgroundColor: 'var(--details-surface)',
                  borderColor: 'var(--details-border)',
                  color: 'var(--details-text-primary)',
                }}
              >
                <RefreshCw size={20} className={loadingFiles ? "animate-spin text-purple-400" : ""} />
              </button>
            )}

            {user?.toLowerCase() === 'admin' && (
            <button
              onClick={() => {
                const curTitle = tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parseMediaName(name).cleanName || '';
                setSearchTitle(curTitle);
                setCustomTitle(curTitle);
                setLogoSearchQuery(curTitle);
                setLogoSearchResults([]);
                setActiveLogoTmdb(tmdb || null);
                const releaseDate = tmdb?.release_date || tmdb?.first_air_date || '';
                setCustomYear((releaseDate || '').substring(0, 4) || parseMediaName(name).year || '');
                setModalTab('info');
                if (tmdb?.no_logo) {
                  setSelectedLogoPath('');
                } else if (tmdb?.custom_logo || tmdb?.logo_path) {
                  setSelectedLogoPath(tmdb.custom_logo || tmdb.logo_path);
                } else if (logoUrl) {
                  const match = logoUrl.match(/https:\/\/image\.tmdb\.org\/t\/p\/(?:original|w\d+)(\/.*)/);
                  setSelectedLogoPath(match ? match[1] : logoUrl);
                } else {
                  setSelectedLogoPath(null);
                }
                setCustomLogoInput('');
                setShowMetadataModal(true);
              }}
              title="Fix Metadata, Logo & Image (Admin Only)"
              className="p-2.5 sm:p-3 rounded-full active:scale-95 transition flex items-center justify-center cursor-pointer border"
              style={{
                backgroundColor: 'var(--details-surface)',
                borderColor: 'var(--details-border)',
                color: 'var(--details-text-primary)',
              }}
            >
              <Edit2 size={20} />
            </button>
            )}
          </div>
        </div>

        {/* Plot / Overview Text */}
        <div className="w-full max-w-2xl text-center pt-2 pb-4 flex flex-col items-center">
          <p 
            className={`text-sm md:text-base leading-relaxed font-medium transition-all ${
              isPlotExpanded ? '' : 'line-clamp-3'
            }`}
            style={{ color: 'var(--details-text-secondary)' }}
          >
            {tmdb?.overview || 'No overview available for this title.'}
          </p>
          {(tmdb?.overview?.length > 150) && (
            <button
              onClick={() => setIsPlotExpanded(!isPlotExpanded)}
              className="text-xs font-bold uppercase tracking-wider mt-2 transition cursor-pointer hover:underline"
              style={{ color: 'var(--details-accent)' }}
            >
              {isPlotExpanded ? 'Show Less' : 'Read More'}
            </button>
          )}
        </div>

        {/* Cast & Crew Section (Deferred loading: 1 Director first + maximum 5 actors) */}
        {castAndCrew.length > 0 ? (
          <div className="w-full min-w-0 max-w-4xl pt-1.5 pb-3 text-left">
            <h3 
              className="text-lg sm:text-xl font-bold tracking-tight mb-3 px-1"
              style={{ color: 'var(--details-text-primary)' }}
            >
              Cast & Crew
            </h3>
            <div className="flex items-start gap-3.5 sm:gap-5 overflow-x-auto pb-3 pt-1 no-scrollbar scroll-smooth">
              {castAndCrew.map((person, idx) => (
                <Link
                  key={`${person.id}-${person.role}-${idx}`}
                  to={`/person/${person.id}`}
                  className="flex flex-col items-center flex-shrink-0 group cursor-pointer w-[76px] sm:w-[90px] text-center transition-transform hover:scale-[1.03]"
                >
                  <div className="w-[76px] h-[76px] sm:w-[90px] sm:h-[90px] rounded-[19px] sm:rounded-[22px] overflow-hidden shadow-md group-hover:shadow-xl transition-all duration-200 flex items-center justify-center bg-black/20 dark:bg-black/30 relative">
                    {person.profilePath ? (
                      <img
                        src={`https://image.tmdb.org/t/p/w185${person.profilePath}`}
                        alt={person.name}
                        loading="lazy"
                        className="w-full h-full object-cover rounded-[19px] sm:rounded-[22px]"
                        onError={(e) => {
                          (e.currentTarget as HTMLElement).style.display = 'none';
                        }}
                      />
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center text-gray-400">
                        <User className="w-7 h-7 opacity-60" />
                      </div>
                    )}
                  </div>
                  <span 
                    className="text-xs sm:text-sm font-bold tracking-tight mt-2 line-clamp-2 w-full text-center leading-tight break-words" 
                    style={{ color: 'var(--details-text-primary)' }}
                    title={person.name}
                  >
                    {person.name}
                  </span>
                  <span 
                    className="text-[10px] sm:text-[11px] font-normal line-clamp-2 w-full text-center mt-0.5 leading-tight break-words opacity-85"
                    style={{ color: 'var(--details-text-secondary, rgba(255, 255, 255, 0.75))' }}
                    title={person.role}
                  >
                    {person.role}
                  </span>
                </Link>
              ))}
            </div>
          </div>
        ) : loadingCredits ? (
          <div className="w-full max-w-4xl pt-1.5 pb-3 text-left animate-pulse">
            <div className="h-6 w-28 bg-black/10 dark:bg-white/10 rounded-lg mb-3 ml-1"></div>
            <div className="flex items-center gap-3.5 sm:gap-5 overflow-hidden pb-3 pt-1">
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="flex flex-col items-center flex-shrink-0 w-[76px] sm:w-[90px]">
                  <div className="w-[76px] h-[76px] sm:w-[90px] sm:h-[90px] rounded-[19px] sm:rounded-[22px] bg-black/10 dark:bg-white/10"></div>
                  <div className="h-3 w-14 bg-black/10 dark:bg-white/10 rounded mt-2"></div>
                  <div className="h-2.5 w-11 bg-black/10 dark:bg-white/10 rounded mt-1"></div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Main Files / Playable Media Section */}
      <div className="px-4 sm:px-8 md:px-12 max-w-7xl mx-auto py-6 relative z-20 space-y-6">
        {user === 'guest' ? (
          <div 
            className="p-8 sm:p-12 rounded-3xl text-center max-w-xl mx-auto shadow-xl border"
            style={{
              backgroundColor: 'var(--details-surface)',
              borderColor: 'var(--details-border)',
            }}
          >
            <div 
              className="w-16 h-16 rounded-2xl mx-auto flex items-center justify-center mb-5 border shadow-inner"
              style={{
                backgroundColor: 'var(--details-surface)',
                color: 'var(--details-accent)',
                borderColor: 'var(--details-border)',
              }}
            >
              <Lock size={30} />
            </div>
            <h3 
              className="text-xl font-extrabold mb-2 tracking-tight"
              style={{ color: 'var(--details-text-primary)' }}
            >
              Sign in to view media files
            </h3>
            <p 
              className="text-sm mb-6 leading-relaxed max-w-md mx-auto"
              style={{ color: 'var(--details-text-secondary)' }}
            >
              Guest preview mode is active. Please log in with your account to access episode listings, stream high-definition video, and download files.
            </p>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
              <Link
                to="/login"
                state={{ from: location.pathname }}
                className="w-full sm:w-auto px-6 py-3.5 rounded-xl font-bold text-sm shadow-lg transition flex items-center justify-center gap-2.5 cursor-pointer hover:scale-[1.02] active:scale-95 border"
                style={{
                  backgroundColor: 'var(--details-surface-hover)',
                  borderColor: 'var(--details-accent)',
                  borderWidth: '1.5px',
                  color: 'var(--details-text-primary)',
                  boxShadow: '0 2px 10px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.1)',
                }}
              >
                <LogIn size={18} style={{ color: 'var(--details-accent)' }} />
                <span>Log In to View Files</span>
              </Link>
            </div>
          </div>
        ) : (
          <>
            {/* Season Selector Dropdown (For TV Series) */}
            {seasonItems.length > 0 && (
              <div className="space-y-3 relative" ref={seasonDropdownRef}>
                <h2 
                  className="text-lg font-bold flex items-center gap-2"
                  style={{ color: 'var(--details-text-primary)' }}
                >
                  <Tv size={20} style={{ color: 'var(--details-accent)' }} />
                  <span>Seasons</span>
                </h2>

                <div className="relative inline-block text-left">
                  <button
                    ref={seasonButtonRef}
                    type="button"
                    onClick={() => {
                      if (seasonItems.length > 1) {
                        if (!isSeasonDropdownOpen) {
                          updateDropdownPlacement();
                        }
                        setIsSeasonDropdownOpen(prev => !prev);
                      }
                    }}
                    disabled={seasonItems.length <= 1}
                    className={`inline-flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-sm font-bold transition-all duration-200 border backdrop-blur-xl backdrop-saturate-[180%] ${
                      seasonItems.length > 1 ? 'cursor-pointer hover:scale-[1.02] active:scale-[0.98]' : 'cursor-default opacity-95'
                    }`}
                    style={{
                      backgroundColor: isSeasonDropdownOpen ? 'var(--details-surface-hover)' : 'var(--details-surface)',
                      borderColor: isSeasonDropdownOpen ? 'var(--details-accent)' : 'var(--details-border)',
                      borderWidth: isSeasonDropdownOpen ? '1.5px' : '1px',
                      color: 'var(--details-text-primary)',
                      boxShadow: isSeasonDropdownOpen 
                        ? '0 4px 18px rgba(0, 0, 0, 0.18)' 
                        : '0 2px 8px rgba(0, 0, 0, 0.10)',
                    }}
                    aria-expanded={isSeasonDropdownOpen}
                    aria-haspopup="listbox"
                  >
                    <Folder size={16} style={{ color: 'var(--details-accent)' }} />
                    <span>
                      {seasonItems[activeSeasonIndex || 0] 
                        ? formatSeasonDisplayName(seasonItems[activeSeasonIndex || 0].name)
                        : 'Select Season'}
                    </span>
                    {seasonItems.length > 1 && (
                      <ChevronDown 
                        size={16} 
                        className={`transition-transform duration-200 ${isSeasonDropdownOpen ? 'rotate-180' : ''}`}
                        style={{ color: 'var(--details-text-secondary)' }} 
                      />
                    )}
                  </button>

                  {/* Floating Popover Menu */}
                  <AnimatePresence>
                    {isSeasonDropdownOpen && seasonItems.length > 1 && (
                      <motion.div
                        initial={{ opacity: 0, y: dropdownPlacement === 'top' ? 6 : -6, scale: 0.98 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: dropdownPlacement === 'top' ? 6 : -6, scale: 0.98 }}
                        transition={{ duration: 0.15, ease: 'easeOut' }}
                        className={`absolute left-0 z-50 min-w-[210px] max-w-[280px] overflow-y-auto rounded-2xl p-1.5 shadow-2xl backdrop-blur-xl backdrop-saturate-[180%] border scrollbar-thin ${
                          dropdownPlacement === 'top' ? 'bottom-full mb-2 origin-bottom-left' : 'top-full mt-2 origin-top-left'
                        }`}
                        style={{
                          maxHeight: `${maxDropdownHeight}px`,
                          backgroundColor: 'var(--details-surface)',
                          borderColor: 'var(--details-border)',
                          boxShadow: dropdownPlacement === 'top'
                            ? '0 -12px 36px rgba(0, 0, 0, 0.25), 0 -2px 6px rgba(0, 0, 0, 0.1)'
                            : '0 12px 36px rgba(0, 0, 0, 0.25), 0 2px 6px rgba(0, 0, 0, 0.1)',
                          color: 'var(--details-text-primary)',
                        }}
                        role="listbox"
                      >
                        {seasonItems.map((season, idx) => {
                          const isActive = (activeSeasonIndex || 0) === idx;
                          const displayName = formatSeasonDisplayName(season.name);
                          return (
                            <button
                              key={idx}
                              role="option"
                              aria-selected={isActive}
                              onClick={() => {
                                setActiveSeasonIndex(idx);
                                setIsSeasonDropdownOpen(false);
                              }}
                              className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-sm transition-all duration-150 cursor-pointer text-left hover:bg-[var(--details-surface-hover)] ${
                                isActive ? 'font-bold shadow-sm' : 'opacity-90 hover:opacity-100 font-medium'
                              }`}
                              style={{
                                backgroundColor: isActive ? 'var(--details-surface-hover)' : 'transparent',
                                borderColor: isActive ? 'var(--details-border)' : 'transparent',
                                borderWidth: '1px',
                                color: isActive ? 'var(--details-accent)' : 'var(--details-text-primary)',
                              }}
                            >
                              <div className="flex items-center gap-2.5 truncate">
                                {isActive ? (
                                  <Check size={16} className="shrink-0" style={{ color: 'var(--details-accent)' }} />
                                ) : (
                                  <span className="w-4 shrink-0" />
                                )}
                                <span className="truncate">{displayName}</span>
                              </div>
                            </button>
                          );
                        })}
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            )}

        {/* Media Files List Header */}
        <div 
          className="flex items-center justify-between pb-3"
          style={{
            borderBottomWidth: '1px',
            borderBottomColor: 'var(--details-border)'
          }}
        >
          <h2 
            className="text-lg font-bold flex items-center gap-2"
            style={{ color: 'var(--details-text-primary)' }}
          >
            <Film size={20} style={{ color: 'var(--details-accent)' }} />
            <span>Available Files & Playback</span>
          </h2>
          <div className="flex items-center gap-3">
            {selectedFiles.length > 0 && (
              <button
                onClick={handleBatchCopy}
                disabled={batchCopyLoading}
                className="px-3 py-1.5 rounded-lg font-medium text-xs transition flex items-center gap-1.5 cursor-pointer disabled:opacity-50 hover:scale-[1.02] active:scale-95 border"
                style={{
                  backgroundColor: 'var(--details-surface-hover)',
                  borderColor: 'var(--details-accent)',
                  borderWidth: '1.5px',
                  color: 'var(--details-text-primary)',
                  boxShadow: '0 2px 10px rgba(0, 0, 0, 0.25), inset 0 1px 1px rgba(255, 255, 255, 0.1)',
                }}
              >
                {batchCopyLoading ? <Loader2 size={14} className="animate-spin" style={{ color: 'var(--details-accent)' }} /> : batchCopied ? <Check size={14} className="text-green-400" /> : <Copy size={14} style={{ color: 'var(--details-accent)' }} />}
                <span>Copy {selectedFiles.length} {selectedFiles.length === 1 ? 'Link' : 'Links'}</span>
              </button>
            )}
            {seasonItems.length === 0 && (
              <span 
                className="text-xs font-medium"
                style={{ color: 'var(--details-text-muted)' }}
              >
                {baseItems.length} {baseItems.length === 1 ? 'file' : 'files'}
              </span>
            )}
          </div>
        </div>

        {/* Download Folder as ZIP Button (ANIME, SERIES, KDRAMA) */}
        {isZipCategory && (
          <div className="pt-3 pb-1 flex items-center justify-center w-full">
            <button
              type="button"
              onClick={() => {
                if (!token || user === 'guest') {
                  alert('Please sign in to download folder as zip');
                  return;
                }
                setShowZipModal(true);
              }}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl font-bold text-xs sm:text-sm tracking-wide transition-all duration-200 cursor-pointer shadow-sm hover:scale-[1.02] active:scale-[0.98] border"
              style={{
                backgroundColor: 'var(--details-surface)',
                borderColor: 'var(--details-border)',
                color: 'var(--details-text-primary)'
              }}
            >
              <Archive size={16} style={{ color: 'var(--details-accent)' }} />
              <span>DOWNLOAD FOLDER AS ZIP</span>
            </button>
          </div>
        )}

        {/* Files Display */}
        {loadingFiles || loadingSeasonFiles ? (
          <div 
            className="flex items-center justify-center py-12 gap-3"
            style={{ color: 'var(--details-text-muted)' }}
          >
            <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--details-accent)' }} />
            <span className="text-sm font-medium">Loading media files...</span>
          </div>
        ) : (
          <div>
            {/* Select All & Refresh Toggle */}
            {((seasonItems.length > 0 && currentSeasonEpisodes.length > 0) || (seasonItems.length === 0 && baseItems.length > 0)) && (
              <div className="flex items-center justify-between mb-3 px-1">
                <div className="flex items-center gap-2">
                  <button 
                    onClick={toggleSelectAll} 
                    className="shrink-0 p-1 rounded transition cursor-pointer flex items-center justify-center"
                    style={{
                      color: (seasonItems.length > 0 ? currentSeasonEpisodes : baseItems).every(f => 
                        selectedFiles.some(s => s.file.name === f.name)
                      ) ? 'var(--details-accent)' : 'var(--details-text-muted)'
                    }}
                    title="Select All"
                  >
                    {(seasonItems.length > 0 ? currentSeasonEpisodes : baseItems).every(f => 
                      selectedFiles.some(s => s.file.name === f.name)
                    ) ? <CheckSquare size={20} /> : <Square size={20} />}
                  </button>
                  <span 
                    className="text-sm font-semibold cursor-pointer" 
                    onClick={toggleSelectAll}
                    style={{ color: 'var(--details-text-secondary)' }}
                  >
                    Select All
                  </span>
                </div>

                <button 
                  onClick={handleRefresh}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-lg transition text-sm font-semibold cursor-pointer border"
                  style={{
                    backgroundColor: 'var(--details-surface)',
                    borderColor: 'var(--details-border)',
                    color: 'var(--details-text-secondary)'
                  }}
                  title="Refresh folder contents"
                >
                  <RefreshCw size={14} className={loadingFiles || loadingSeasonFiles ? "animate-spin" : ""} style={{ color: 'var(--details-text-secondary)' }} />
                  <span className="hidden sm:inline">Refresh</span>
                </button>
              </div>
            )}
            
            {/* Show Season Episodes if TV series, or Base Files if Movie / single folder */}
            {seasonItems.length > 0 ? (
              currentSeasonEpisodes.length > 0 ? (
                <div className="grid grid-cols-1 gap-3">
                  {currentSeasonEpisodes.map((file, idx) => {
                    const selectedSeasonFolder = seasonItems[activeSeasonIndex || 0];
                    const itemPath = `${actualFolderOpenlistPath.replace(/^\/+/, '')}/${selectedSeasonFolder.name}`;
                    const meta = extractFileMetadata(file.name, file.size);
                    if (meta.seasonNum === null) {
                        const folderSeason = getFolderSeasonNum(selectedSeasonFolder.name);
                        meta.seasonNum = folderSeason !== null ? folderSeason : ((activeSeasonIndex || 0) + 1);
                    }
                    const isWatched = watchedItems.some(i => i.name === file.name && i.parentPath === itemPath);
                    const isSelected = selectedFiles.some(i => i.file.name === file.name && i.path === itemPath);

                    let seasonData = tmdbSeasonsData[meta.seasonNum !== null ? meta.seasonNum : 1];
                    const targetEpNum = meta.episodeNum !== null ? meta.episodeNum : (idx + 1);
                    
                    let tmdbEpisode = seasonData?.episodes?.find((ep: any) => ep.episode_number === targetEpNum);
                    
                    if (!tmdbEpisode && targetEpNum !== null) {
                        tmdbEpisode = Object.values(tmdbSeasonsData)
                            .flatMap((s: any) => s?.episodes || [])
                            .find((ep: any) => ep.episode_number === targetEpNum);
                    }
                    
                    if (!tmdbEpisode && seasonData?.episodes?.[idx]) {
                        tmdbEpisode = seasonData.episodes[idx];
                    }

                    return (
                      <FileRowItem 
                        key={idx}
                        file={file}
                        itemPath={itemPath}
                        meta={meta}
                        isWatched={isWatched}
                        toggleWatched={toggleWatched}
                        setIntentModalData={setIntentModalData}
                        token={token}
                        config={config}
                        isSelected={isSelected}
                        toggleSelection={() => toggleSelection(file, itemPath)}
                        tmdbEpisode={tmdbEpisode}
                        showToast={(msg) => { setToast(msg); setTimeout(() => setToast(''), 2500); }}
                        isTvMedia={isTvMedia}
                        fallbackLandscapePoster={fallbackLandscapePoster || seasonData?.poster_path}
                        user={user}
                        tmdb={tmdb}
                        initialTmdb={initialTmdb}
                      />
                    );
                  })}
                </div>
              ) : (
                <div 
                  className="text-center py-12 text-sm"
                  style={{ color: 'var(--details-text-muted)' }}
                >
                  No playable media files found in this season.
                </div>
              )
            ) : baseItems.length > 0 ? (
              <div className="grid grid-cols-1 gap-3">
                {baseItems.map((file, idx) => {
                  let itemPath = actualFolderOpenlistPath.replace(/^\/+/, '');
                  const meta = extractFileMetadata(file.name, file.size);
                  if (meta.seasonNum === null) {
                      const folderSeason = getFolderSeasonNum(actualFolderOpenlistPath.split('/').pop() || '');
                      meta.seasonNum = folderSeason !== null ? folderSeason : (isTvMedia ? 1 : null);
                  }
                  const isWatched = watchedItems.some(i => i.name === file.name && i.parentPath === itemPath);
                  const isSelected = selectedFiles.some(i => i.file.name === file.name && i.path === itemPath);

                  let seasonData = tmdbSeasonsData[meta.seasonNum !== null ? meta.seasonNum : 1];
                  const targetEpNum = meta.episodeNum !== null ? meta.episodeNum : (idx + 1);
                  
                  let tmdbEpisode = seasonData?.episodes?.find((ep: any) => ep.episode_number === targetEpNum);
                  
                  if (!tmdbEpisode && targetEpNum !== null) {
                      tmdbEpisode = Object.values(tmdbSeasonsData)
                          .flatMap((s: any) => s?.episodes || [])
                          .find((ep: any) => ep.episode_number === targetEpNum);
                  }
                  
                  if (!tmdbEpisode && seasonData?.episodes?.[idx]) {
                      tmdbEpisode = seasonData.episodes[idx];
                  }

                  return (
                    <FileRowItem 
                      key={idx}
                      file={file}
                      itemPath={itemPath}
                      meta={meta}
                      isWatched={isWatched}
                      toggleWatched={toggleWatched}
                      setIntentModalData={setIntentModalData}
                      token={token}
                      config={config}
                      isSelected={isSelected}
                      toggleSelection={() => toggleSelection(file, itemPath)}
                      tmdbEpisode={tmdbEpisode}
                      showToast={(msg) => { setToast(msg); setTimeout(() => setToast(''), 2500); }}
                      isTvMedia={isTvMedia}
                      fallbackLandscapePoster={fallbackLandscapePoster || seasonData?.poster_path}
                      user={user}
                      tmdb={tmdb}
                      initialTmdb={initialTmdb}
                    />
                  );
                })}
              </div>
            ) : (
              <div className="text-center py-12 flex flex-col items-center justify-center">
                <span 
                  className="text-sm font-medium"
                  style={{ color: 'var(--details-text-muted)' }}
                >
                  {(() => {
                    const effectiveDigitalDate = tmdb?.digital_release_date || location.state?.item?.digitalReleaseDate || location.state?.item?.digital_release_date || location.state?.tmdbData?.digital_release_date;
                    if (effectiveDigitalDate) {
                      const dateStr = effectiveDigitalDate.includes('T') ? effectiveDigitalDate : `${effectiveDigitalDate}T00:00:00`;
                      const d = new Date(dateStr);
                      return `Digital Release: ${d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}`;
                    }
                    if (tmdb?.release_date || tmdb?.first_air_date) {
                      const dateStr = (tmdb.release_date || tmdb.first_air_date).includes('T') ? (tmdb.release_date || tmdb.first_air_date) : `${tmdb.release_date || tmdb.first_air_date}T00:00:00`;
                      const d = new Date(dateStr);
                      return `Release Date: ${d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}`;
                    }
                    return 'No playable media files found in this folder.';
                  })()}
                </span>
                {user === 'admin' && (
                  <button
                    onClick={() => {
                      const newPath = prompt('Enter the Openlist path for this title:', actualItemOpenlistPath);
                      if (newPath !== null && tmdb?.id) {
                        axios.post('/api/meta/digital-path', { tmdbId: tmdb.id, path: newPath }, { headers: { Authorization: token } })
                          .then(() => {
                            setActualPathOverride(newPath);
                          })
                          .catch(e => alert('Failed to update path: ' + e.message));
                      }
                    }}
                    className="mt-4 px-4 py-2 rounded-xl transition text-sm font-semibold flex items-center gap-2 cursor-pointer border"
                    style={{
                      backgroundColor: 'var(--details-surface)',
                      borderColor: 'var(--details-border)',
                      color: 'var(--details-text-primary)'
                    }}
                  >
                    <Edit2 size={16} />
                    <span>Edit Openlist Path</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
          </>
        )}
      </div>

      {/* Trailer Modal */}
      <AnimatePresence>
        {showTrailerModal && trailerUrl && (
          <div className="fixed inset-0 z-[120] bg-black/90 backdrop-blur-md flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-black rounded-2xl overflow-hidden max-w-4xl w-full aspect-video relative shadow-2xl border border-white/10"
            >
              <div className="absolute top-4 right-4 z-10 flex items-center gap-2">
                <a 
                  href={trailerUrl.replace('/embed/', '/watch?v=').replace('?autoplay=1&rel=0', '')}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="p-2 text-white bg-black/60 hover:bg-[#FF0000] rounded-full backdrop-blur-md transition cursor-pointer flex items-center justify-center shadow-lg"
                  title="Open on YouTube"
                >
                  <Youtube size={20} />
                </a>
                <button 
                  onClick={() => setShowTrailerModal(false)}
                  className="p-2 text-white bg-black/60 hover:bg-black rounded-full backdrop-blur-md transition cursor-pointer flex items-center justify-center"
                  title="Close Trailer"
                >
                  <X size={20} />
                </button>
              </div>
              <iframe 
                src={trailerUrl} 
                title="Trailer" 
                className="w-full h-full border-0"
                allow="autoplay; encrypted-media; picture-in-picture"
                allowFullScreen
              />
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Intent Player Selection Modal */}
      <AnimatePresence>
        {intentModalData && (
          <IntentPlayerModal 
            item={intentModalData.item}
            itemPath={intentModalData.path}
            token={token}
            config={config}
            onClose={() => setIntentModalData(null)}
            onPlayWeb={(url) => { 
              setPlayingUrl(url); 
              setPlayingItemData(intentModalData); 
              recordWatched(intentModalData.item.name, intentModalData.path, intentModalData.tmdbEpisode);
            }}
            onExternalPlay={() => {
              recordWatched(intentModalData.item.name, intentModalData.path, intentModalData.tmdbEpisode);
            }}
            user={user}
            tmdb={tmdb || initialTmdb}
            tmdbEpisode={intentModalData.tmdbEpisode}
            showToast={(msg) => { setToast(msg); setTimeout(() => setToast(''), 2500); }}
            isTvMedia={isTvMedia}
            colorPalette={colorPalette}
          />
        )}
      </AnimatePresence>

      {/* In-Browser Video Player Component */}
      <AnimatePresence>
        {playingUrl && (() => {
          const ep = playingItemData?.tmdbEpisode;
          let playerTitle = name;
          const filename = playingItemData?.item?.name || playingItemData?.file?.name || playingItemData?.rawItem?.name || playingUrl.split('?')[0].split('/').pop() || '';
          let subtitles = [];
          
          const sMatch = filename.match(/s(\d+)e(\d+)/i);
          const seasonNum = ep?.season_number !== undefined ? ep.season_number : (sMatch ? parseInt(sMatch[1], 10) : undefined);
          const episodeNum = ep?.episode_number !== undefined ? ep.episode_number : (sMatch ? parseInt(sMatch[2], 10) : undefined);

          if (tmdb) {
            const tmdbId = tmdb.id;
            let query = `?tmdb_id=${tmdbId}&type=${ep || isTvMedia ? 'episode' : 'movie'}&filename=${encodeURIComponent(filename)}`;
            if (seasonNum !== undefined && episodeNum !== undefined) {
              query += `&season=${seasonNum}&episode=${episodeNum}`;
              playerTitle = `${name} - S${seasonNum}E${episodeNum}: ${ep?.name || 'Episode ' + episodeNum}`;
            }
            
            subtitles = [
              { src: `/api/subtitles${query}&language=en`, label: 'English (Wyzie)', srclang: 'en' }
            ];
          }

          // Properly resolve runtime for TV episodes (ep.runtime, tmdb.episode_run_time[0]) and movies (tmdb.runtime)
          const rawRuntime = ep?.runtime || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time[0]) || tmdb?.runtime;
          const computedRuntime = (typeof rawRuntime === 'number' && rawRuntime > 0) ? rawRuntime * 60 : undefined;

          return (
            <VideoPlayer 
              src={playingUrl} 
              title={playerTitle} 
              poster={backdropUrl || posterUrl}
              tmdbId={tmdb?.id}
              mediaType={ep || isTvMedia ? 'episode' : 'movie'}
              season={seasonNum}
              episode={episodeNum}
              filename={filename}
              runtime={computedRuntime}
              subtitles={subtitles}
              onClose={() => { setPlayingUrl(''); setPlayingItemData(null); }} 
            />
          );
        })()}
      </AnimatePresence>

      {/* Metadata Correction & Logo Fix Modal */}
      <AnimatePresence>
        {showMetadataModal && user?.toLowerCase() === 'admin' && (
          <div className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 overflow-y-auto" onClick={() => setShowMetadataModal(false)}>
            <motion.div 
              onClick={(e) => e.stopPropagation()}
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95 }}
              className="bg-[#fffcf9] dark:bg-[#121218] border border-black/10 dark:border-white/10 rounded-2xl p-4 sm:p-6 max-w-lg w-full shadow-2xl relative space-y-4 my-auto overflow-hidden box-border"
            >
              <button 
                onClick={() => setShowMetadataModal(false)} 
                className="absolute top-3.5 right-3.5 p-2 text-gray-500 hover:text-black dark:hover:text-white rounded-full bg-black/5 dark:bg-white/5 transition cursor-pointer z-10"
              >
                <X size={18} />
              </button>

              <div className="flex items-center justify-between pr-8 min-w-0">
                <div className="min-w-0 flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-purple-600/10 text-purple-600 dark:text-purple-400 flex items-center justify-center shrink-0">
                    {modalTab === 'info' ? <Edit2 size={16} /> : modalTab === 'logo' ? <ImageIcon size={16} /> : <Film size={16} />}
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-base sm:text-lg font-bold text-black dark:text-white truncate">
                      {modalTab === 'info' ? 'Fix Metadata' : modalTab === 'logo' ? 'Fix Title Logo' : 'Fix Backdrop Image'}
                    </h3>
                    <p className="text-[11px] text-gray-500 truncate">
                      {modalTab === 'info' 
                        ? 'Search TMDB or specify custom media info' 
                        : modalTab === 'logo' 
                        ? 'Select or override the title logo from TMDB' 
                        : 'Choose from 5 available TMDB backdrops or set custom image'}
                    </p>
                  </div>
                </div>
              </div>

              {/* Tab Switcher */}
              <div className="flex items-center gap-1.5 p-1 bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10">
                <button
                  type="button"
                  onClick={() => setModalTab('info')}
                  className={`flex-1 py-2 px-2.5 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    modalTab === 'info'
                      ? 'bg-purple-600 text-white shadow-sm'
                      : 'text-gray-600 dark:text-gray-400 hover:text-black dark:hover:text-white'
                  }`}
                >
                  <Edit2 size={13} />
                  <span>Info</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const curTitle = tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parseMediaName(name).cleanName || '';
                    setModalTab('logo');
                    setLogoSearchQuery(curTitle);
                    if (tmdb?.id) {
                      setActiveLogoTmdb(tmdb);
                      const isTv = tmdb.media_type === 'tv' || Boolean(tmdb.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
                      fetchAvailableLogos(tmdb.id, isTv ? 'tv' : 'movie', tmdb);
                    }
                  }}
                  className={`flex-1 py-2 px-2.5 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    modalTab === 'logo'
                      ? 'bg-purple-600 text-white shadow-sm'
                      : 'text-gray-600 dark:text-gray-400 hover:text-black dark:hover:text-white'
                  }`}
                >
                  <ImageIcon size={13} />
                  <span>Fix Logo</span>
                  {logoUrl && (
                    <span className="w-1.5 h-1.5 rounded-full bg-green-400 shrink-0" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const curTitle = tmdb?.custom_title || tmdb?._customTitle || location.state?.item?.customTitle || location.state?.customTitle || tmdb?.title || tmdb?.name || parseMediaName(name).cleanName || '';
                    setModalTab('image');
                    setBackdropSearchQuery(curTitle);
                    const curBackdrop = tmdb?.backdrop_path || tmdb?.custom_backdrop || '';
                    if (curBackdrop) setSelectedBackdropPath(curBackdrop);
                    if (tmdb?.id) {
                      setActiveBackdropTmdb(tmdb);
                      const isTv = tmdb.media_type === 'tv' || Boolean(tmdb.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
                      fetchAvailableBackdrops(tmdb.id, isTv ? 'tv' : 'movie', tmdb);
                    }
                  }}
                  className={`flex-1 py-2 px-2.5 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${
                    modalTab === 'image'
                      ? 'bg-purple-600 text-white shadow-sm'
                      : 'text-gray-600 dark:text-gray-400 hover:text-black dark:hover:text-white'
                  }`}
                >
                  <Film size={13} />
                  <span>Fix Image</span>
                  {backdropUrl && (
                    <span className="w-1.5 h-1.5 rounded-full bg-green-400 shrink-0" />
                  )}
                </button>
              </div>

              {/* TAB 1: METADATA INFO */}
              {modalTab === 'info' && (
                <div className="space-y-4 w-full min-w-0">
                  {/* Openlist Path Display */}
                  {actualOpenlistPath && (
                    <div className="bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 rounded-xl p-3 flex items-center justify-between gap-3 min-w-0">
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <Folder size={16} className="text-purple-600 dark:text-purple-400 shrink-0" />
                        <div className="min-w-0 flex-1">
                          <div className="text-[10px] uppercase font-bold text-gray-500 tracking-wider">Openlist Path</div>
                          <div 
                            className="text-xs font-mono text-black dark:text-white truncate select-all" 
                            title={actualOpenlistPath.startsWith('/') ? actualOpenlistPath : `/${actualOpenlistPath}`}
                          >
                            {actualOpenlistPath.startsWith('/') ? actualOpenlistPath : `/${actualOpenlistPath}`}
                          </div>
                        </div>
                      </div>
                      <button 
                        type="button"
                        onClick={() => {
                          const p = actualOpenlistPath.startsWith('/') ? actualOpenlistPath : `/${actualOpenlistPath}`;
                          navigator.clipboard.writeText(p);
                          setCopiedModalPath(true);
                          setTimeout(() => setCopiedModalPath(false), 2000);
                        }}
                        title="Copy Openlist Path"
                        className="p-1.5 rounded-lg bg-black/5 hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10 text-gray-600 dark:text-gray-300 transition shrink-0 cursor-pointer"
                      >
                        {copiedModalPath ? <Check size={14} className="text-green-500" /> : <Copy size={14} />}
                      </button>
                    </div>
                  )}

                  <div className="w-full min-w-0">
                    <label className="block text-gray-600 dark:text-gray-400 mb-1.5 text-[10px] font-bold uppercase tracking-wider">Search TMDB</label>
                    <div className="flex items-center gap-2 w-full min-w-0">
                      <input 
                        type="text"
                        value={searchTitle}
                        onChange={(e) => setSearchTitle(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleSearchTMDB()}
                        placeholder="Search title, TMDb ID, or IMDb ID (e.g. tt1234567)..."
                        className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-sm focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                      <button 
                        onClick={handleSearchTMDB}
                        disabled={searching}
                        title="Search"
                        className="w-10 h-10 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-semibold text-xs transition flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-50"
                      >
                        {searching ? <Loader2 size={16} className="animate-spin" /> : <Search size={16} />}
                      </button>
                    </div>
                  </div>

                  {searchResults.length > 0 && (
                    <div className="max-h-48 overflow-y-auto space-y-2 pr-1 custom-scrollbar w-full min-w-0">
                      {searchResults.map((result, idx) => (
                        <div 
                          key={idx}
                          onClick={() => handleSelectTMDBResult(result)}
                          className="p-3 rounded-xl bg-black/5 dark:bg-white/5 hover:bg-purple-600/10 border border-black/10 dark:border-white/10 hover:border-purple-500/40 cursor-pointer transition flex items-center gap-3 w-full min-w-0"
                        >
                          {result.poster_path && (
                            <img 
                              src={`https://image.tmdb.org/t/p/w92${result.poster_path}`} 
                              alt={result.title || result.name} 
                              className="w-10 h-14 object-cover rounded-lg shrink-0"
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <h4 className="text-xs font-bold text-black dark:text-white truncate">
                              {result.title || result.name}
                            </h4>
                            <p className="text-[11px] text-gray-500 truncate mt-0.5">
                              {result.release_date || result.first_air_date || 'N/A'} • {result.media_type || category}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  
                  <div className="pt-2 border-t border-black/10 dark:border-white/10 w-full min-w-0">
                    <label className="block text-gray-600 dark:text-gray-400 mb-2 text-[10px] font-bold uppercase tracking-wider">Or Set Custom Metadata</label>
                    <div className="flex flex-col sm:flex-row gap-2 mb-2 w-full min-w-0">
                      <input 
                        type="text"
                        value={customTitle}
                        onChange={(e) => setCustomTitle(e.target.value)}
                        placeholder="Custom Title..."
                        className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-sm focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                      <input 
                        type="text"
                        value={customYear}
                        onChange={(e) => setCustomYear(e.target.value)}
                        placeholder="Year"
                        className="w-full sm:w-28 min-w-0 px-3.5 py-2.5 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-sm focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                    </div>
                    <button 
                      onClick={handleSaveCustomMetadata}
                      disabled={savingCustom || !customTitle.trim()}
                      className="w-full px-4 py-2.5 rounded-xl bg-black/10 hover:bg-black/20 dark:bg-white/10 dark:hover:bg-white/20 text-black dark:text-white font-semibold text-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      {savingCustom ? <Loader2 size={16} className="animate-spin" /> : <Edit2 size={16} />}
                      Save Custom Metadata
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 2: FIX LOGO */}
              {modalTab === 'logo' && (
                <div className="space-y-3.5 w-full min-w-0">
                  {/* Search Bar for Logos by TMDB ID or Title */}
                  <div className="w-full min-w-0 space-y-1.5">
                    <label className="block text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider">
                      Search Logo via TMDB ID or Title
                    </label>
                    <div className="flex items-center gap-2 w-full min-w-0">
                      <input
                        type="text"
                        value={logoSearchQuery}
                        onChange={(e) => setLogoSearchQuery(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleSearchLogos()}
                        placeholder="Search title, TMDb ID, or IMDb ID (e.g. tt1234567)..."
                        className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-xs focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                      <button
                        type="button"
                        onClick={() => handleSearchLogos()}
                        disabled={searchingLogos || !logoSearchQuery.trim()}
                        className="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-semibold text-xs transition flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50 shadow-sm"
                      >
                        {searchingLogos ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                        <span>Search</span>
                      </button>
                    </div>
                  </div>

                  {/* Multiple Search Candidates Picker (if searching by title returned multiple matches) */}
                  {logoSearchResults.length > 1 && (
                    <div className="space-y-1.5">
                      <span className="text-[10px] uppercase font-bold text-gray-500 tracking-wider">
                        Matched Titles ({logoSearchResults.length})
                      </span>
                      <div className="flex gap-2 overflow-x-auto pb-1.5 custom-scrollbar">
                        {logoSearchResults.map((resItem: any, rIdx: number) => {
                          const isCurrentActive = String(activeLogoTmdb?.id) === String(resItem.id);
                          return (
                            <button
                              key={rIdx}
                              type="button"
                              onClick={() => {
                                setActiveLogoTmdb(resItem);
                                const isTv = resItem.media_type === 'tv' || Boolean(resItem.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
                                fetchAvailableLogos(resItem.id, isTv ? 'tv' : 'movie', resItem);
                              }}
                              className={`flex items-center gap-2 p-1.5 pr-2.5 rounded-xl border text-left shrink-0 transition cursor-pointer ${
                                isCurrentActive
                                  ? 'bg-purple-600/15 border-purple-500 text-purple-600 dark:text-purple-400 font-bold'
                                  : 'bg-black/5 dark:bg-white/5 border-black/10 dark:border-white/10 hover:bg-black/10 dark:hover:bg-white/10 text-gray-700 dark:text-gray-300'
                              }`}
                            >
                              {resItem.poster_path ? (
                                <img
                                  src={`https://image.tmdb.org/t/p/w92${resItem.poster_path}`}
                                  alt=""
                                  className="w-6 h-8 object-cover rounded-md"
                                />
                              ) : (
                                <div className="w-6 h-8 rounded-md bg-purple-600/20 flex items-center justify-center text-[9px] font-bold">
                                  TMDB
                                </div>
                              )}
                              <div className="min-w-0 max-w-[140px]">
                                <div className="text-[11px] truncate font-medium">{resItem.title || resItem.name}</div>
                                <div className="text-[9px] text-gray-500 flex items-center gap-1">
                                  <span>{(resItem.release_date || resItem.first_air_date || '').substring(0, 4)}</span>
                                  <span>•</span>
                                  <span className="font-mono">#{resItem.id}</span>
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Selected Logo Preview Banner */}
                  <div className="bg-black/90 dark:bg-black border border-black/10 dark:border-white/15 rounded-xl p-3 flex flex-col items-center justify-center min-h-[84px] relative overflow-hidden">
                    <span className="absolute top-2 left-2.5 text-[9px] uppercase tracking-wider font-bold text-gray-400">
                      Selected Logo Preview
                    </span>
                    {activeLogoTmdb?.id && (
                      <span className="absolute top-2 right-2.5 text-[9px] font-mono text-purple-400 bg-purple-950/60 px-1.5 py-0.5 rounded border border-purple-500/30">
                        TMDB #{activeLogoTmdb.id}
                      </span>
                    )}
                    {selectedLogoPath ? (
                      <img
                        src={selectedLogoPath.startsWith('http') ? selectedLogoPath : `https://image.tmdb.org/t/p/w500${selectedLogoPath}`}
                        alt="Logo Preview"
                        className="max-h-12 max-w-[85%] object-contain filter drop-shadow-md mt-3"
                      />
                    ) : selectedLogoPath === '' ? (
                      <div className="text-xs font-medium text-gray-400 mt-4 flex items-center gap-1.5">
                        <Type size={14} className="text-purple-400" />
                        <span>Text Title Mode (No Logo)</span>
                      </div>
                    ) : (
                      <div className="text-xs text-gray-500 mt-4">No logo selected</div>
                    )}
                  </div>

                  {/* TMDB Available Logos (Scrollable) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5">
                        <span>Available TMDB Logos</span>
                        {availableLogos.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded-md bg-purple-600/20 text-purple-600 dark:text-purple-400 text-[10px] font-mono">
                            {availableLogos.length}
                          </span>
                        )}
                        {activeLogoTmdb && (
                          <span className="text-[10px] text-gray-400 truncate max-w-[150px] font-normal">
                            ({activeLogoTmdb.title || activeLogoTmdb.name || `ID ${activeLogoTmdb.id}`})
                          </span>
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => fetchAvailableLogos(activeLogoTmdb?.id || tmdb?.id)}
                        disabled={loadingLogos}
                        className="text-[11px] font-semibold text-purple-600 dark:text-purple-400 hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw size={12} className={loadingLogos ? "animate-spin" : ""} />
                        <span>Reload</span>
                      </button>
                    </div>

                    {loadingLogos ? (
                      <div className="p-6 flex flex-col items-center justify-center gap-2 bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 text-gray-500">
                        <Loader2 size={20} className="animate-spin text-purple-600 dark:text-purple-400" />
                        <span className="text-xs">Fetching official logos from TMDB...</span>
                      </div>
                    ) : availableLogos.length > 0 ? (
                      <div className="max-h-44 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2 p-2 bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 custom-scrollbar">
                        {availableLogos.map((logo, idx) => {
                          const isSelected = selectedLogoPath === logo.file_path;
                          return (
                            <div
                              key={idx}
                              onClick={() => {
                                setSelectedLogoPath(logo.file_path);
                                setCustomLogoInput('');
                              }}
                              className={`relative aspect-[16/9] rounded-lg p-2 flex flex-col items-center justify-center cursor-pointer transition border bg-black/90 hover:bg-black group ${
                                isSelected
                                  ? 'border-purple-500 ring-2 ring-purple-500/50 shadow-md'
                                  : 'border-white/10 hover:border-white/30'
                              }`}
                            >
                              {isSelected && (
                                <div className="absolute top-1 right-1 w-4 h-4 rounded-full bg-purple-600 text-white flex items-center justify-center shadow z-10">
                                  <Check size={10} strokeWidth={3} />
                                </div>
                              )}
                              <img
                                src={`https://image.tmdb.org/t/p/w300${logo.file_path}`}
                                alt="TMDB Logo"
                                className="max-h-9 max-w-full object-contain filter drop-shadow group-hover:scale-105 transition"
                              />
                              <div className="absolute bottom-1 left-1 right-1 flex items-center justify-between text-[8px] text-gray-400 px-0.5 pointer-events-none">
                                <span className="uppercase font-mono font-bold bg-white/15 px-1 rounded text-[7px] text-gray-200">
                                  {logo.iso_639_1 ? logo.iso_639_1 : 'ALL'}
                                </span>
                                {logo.width && logo.height && (
                                  <span className="opacity-70 font-mono text-[7px]">
                                    {logo.width}x{logo.height}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="p-4 text-center bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 space-y-1">
                        <p className="text-xs font-semibold text-gray-700 dark:text-gray-300">No logos found on TMDB</p>
                        <p className="text-[11px] text-gray-500">
                          Search by TMDB ID or title using the search bar above, or provide a custom logo image URL below.
                        </p>
                      </div>
                    )}

                    {/* Remove Logo / Text Mode Button */}
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedLogoPath('');
                        setCustomLogoInput('');
                      }}
                      className={`w-full py-2 px-3 rounded-xl border text-xs font-semibold flex items-center justify-between transition cursor-pointer ${
                        selectedLogoPath === ''
                          ? 'bg-purple-600/10 border-purple-500 text-purple-600 dark:text-purple-400'
                          : 'bg-black/5 dark:bg-white/5 border-black/10 dark:border-white/10 hover:bg-black/10 dark:hover:bg-white/10 text-gray-700 dark:text-gray-300'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <Type size={14} />
                        <span>Use Plain Text Title (Remove Logo)</span>
                      </div>
                      {selectedLogoPath === '' && <Check size={14} className="text-purple-600 dark:text-purple-400" />}
                    </button>
                  </div>

                  {/* Custom Logo URL Input */}
                  <div className="pt-2 border-t border-black/10 dark:border-white/10 space-y-1.5">
                    <label className="block text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider">
                      Or Custom Logo URL
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={customLogoInput}
                        onChange={(e) => {
                          setCustomLogoInput(e.target.value);
                          if (e.target.value.trim()) {
                            setSelectedLogoPath(e.target.value.trim());
                          }
                        }}
                        placeholder="https://example.com/logo.png"
                        className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-xs focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                    </div>
                  </div>

                  {/* Apply Logo Button */}
                  <button
                    type="button"
                    onClick={() => handleSaveLogo()}
                    disabled={savingLogo}
                    className="w-full py-2.5 px-4 rounded-xl bg-purple-600 hover:bg-purple-700 active:scale-[0.99] text-white font-semibold text-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 shadow-md"
                  >
                    {savingLogo ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                    <span>Apply & Save Logo Persistently</span>
                  </button>
                </div>
              )}

              {/* TAB 3: FIX IMAGE (BACKDROP) */}
              {modalTab === 'image' && (
                <div className="space-y-3.5 w-full min-w-0">
                  {/* Search Bar for Backdrops by TMDB ID or Title */}
                  <div className="w-full min-w-0 space-y-1.5">
                    <label className="block text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider">
                      Search Image via TMDB ID or Title
                    </label>
                    <div className="flex items-center gap-2 w-full min-w-0">
                      <input
                        type="text"
                        value={backdropSearchQuery}
                        onChange={(e) => setBackdropSearchQuery(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && handleSearchBackdrops()}
                        placeholder="Search title, TMDb ID, or IMDb ID (e.g. tt1234567)..."
                        className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-xs focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                      <button
                        type="button"
                        onClick={() => handleSearchBackdrops()}
                        disabled={searchingBackdrops || !backdropSearchQuery.trim()}
                        className="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-semibold text-xs transition flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50 shadow-sm"
                      >
                        {searchingBackdrops ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                        <span>Search</span>
                      </button>
                    </div>
                  </div>

                  {/* Multiple Search Candidates Picker (if searching by title returned multiple matches) */}
                  {backdropSearchResults.length > 1 && (
                    <div className="space-y-1.5">
                      <span className="text-[10px] uppercase font-bold text-gray-500 tracking-wider">
                        Matched Titles ({backdropSearchResults.length})
                      </span>
                      <div className="flex gap-2 overflow-x-auto pb-1.5 custom-scrollbar">
                        {backdropSearchResults.map((resItem: any, rIdx: number) => {
                          const isCurrentActive = String(activeBackdropTmdb?.id) === String(resItem.id);
                          return (
                            <button
                              key={rIdx}
                              type="button"
                              onClick={() => {
                                setActiveBackdropTmdb(resItem);
                                const isTv = resItem.media_type === 'tv' || Boolean(resItem.first_air_date) || ['SERIES', 'KDRAMA', 'ADRAMA', 'ANIME'].includes(category);
                                fetchAvailableBackdrops(resItem.id, isTv ? 'tv' : 'movie', resItem);
                              }}
                              className={`flex items-center gap-2 p-1.5 pr-2.5 rounded-xl border text-left shrink-0 transition cursor-pointer ${
                                isCurrentActive
                                  ? 'bg-purple-600/15 border-purple-500 text-purple-600 dark:text-purple-400 font-bold'
                                  : 'bg-black/5 dark:bg-white/5 border-black/10 dark:border-white/10 hover:bg-black/10 dark:hover:bg-white/10 text-gray-700 dark:text-gray-300'
                              }`}
                            >
                              {resItem.poster_path ? (
                                <img
                                  src={`https://image.tmdb.org/t/p/w92${resItem.poster_path}`}
                                  alt=""
                                  className="w-6 h-8 object-cover rounded-md"
                                />
                              ) : (
                                <div className="w-6 h-8 rounded-md bg-purple-600/20 flex items-center justify-center text-[9px] font-bold">
                                  TMDB
                                </div>
                              )}
                              <div className="min-w-0 max-w-[140px]">
                                <div className="text-[11px] truncate font-medium">{resItem.title || resItem.name}</div>
                                <div className="text-[9px] text-gray-500 flex items-center gap-1">
                                  <span>{(resItem.release_date || resItem.first_air_date || '').substring(0, 4)}</span>
                                  <span>•</span>
                                  <span className="font-mono">#{resItem.id}</span>
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Selected Backdrop Preview Banner */}
                  <div className="bg-black/90 dark:bg-black border border-black/10 dark:border-white/15 rounded-xl p-2.5 flex flex-col items-center justify-center min-h-[110px] relative overflow-hidden group">
                    <span className="absolute top-2 left-2.5 text-[9px] uppercase tracking-wider font-bold text-gray-300 bg-black/60 px-1.5 py-0.5 rounded backdrop-blur-sm z-10">
                      Selected Backdrop Preview
                    </span>
                    {activeBackdropTmdb?.id && (
                      <span className="absolute top-2 right-2.5 text-[9px] font-mono text-purple-400 bg-black/60 px-1.5 py-0.5 rounded border border-purple-500/30 backdrop-blur-sm z-10">
                        TMDB #{activeBackdropTmdb.id}
                      </span>
                    )}
                    {selectedBackdropPath ? (
                      <div className="w-full aspect-[16/9] max-h-40 rounded-lg overflow-hidden relative shadow-inner mt-4">
                        <img
                          src={selectedBackdropPath.startsWith('http') ? selectedBackdropPath : `https://image.tmdb.org/t/p/w780${selectedBackdropPath}`}
                          alt="Backdrop Preview"
                          className="w-full h-full object-cover"
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent pointer-events-none" />
                        <div className="absolute bottom-1.5 left-2 right-2 flex items-center justify-between text-[10px] text-white/90">
                          <span className="font-semibold truncate drop-shadow">
                            {activeBackdropTmdb?.title || activeBackdropTmdb?.name || tmdb?.title || tmdb?.name || 'Selected Backdrop'}
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="text-xs text-gray-500 my-6 flex flex-col items-center gap-1">
                        <Film size={20} className="opacity-40" />
                        <span>No backdrop selected</span>
                      </div>
                    )}
                  </div>

                  {/* TMDB Available Backdrops (Display 5) */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider flex items-center gap-1.5">
                        <span>Available TMDB Backdrops (5 Textless Choices)</span>
                        {availableBackdrops.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded-md bg-purple-600/20 text-purple-600 dark:text-purple-400 text-[10px] font-mono">
                            {availableBackdrops.length}
                          </span>
                        )}
                        {activeBackdropTmdb && (
                          <span className="text-[10px] text-gray-400 truncate max-w-[150px] font-normal">
                            ({activeBackdropTmdb.title || activeBackdropTmdb.name || `ID ${activeBackdropTmdb.id}`})
                          </span>
                        )}
                      </label>
                      <button
                        type="button"
                        onClick={() => fetchAvailableBackdrops(activeBackdropTmdb?.id || tmdb?.id)}
                        disabled={loadingBackdrops}
                        className="text-[11px] font-semibold text-purple-600 dark:text-purple-400 hover:underline flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw size={12} className={loadingBackdrops ? "animate-spin" : ""} />
                        <span>Reload</span>
                      </button>
                    </div>

                    {loadingBackdrops ? (
                      <div className="p-6 flex flex-col items-center justify-center gap-2 bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 text-gray-500">
                        <Loader2 size={20} className="animate-spin text-purple-600 dark:text-purple-400" />
                        <span className="text-xs">Fetching textless backdrops from TMDB...</span>
                      </div>
                    ) : availableBackdrops.length > 0 ? (
                      <div className="max-h-52 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-2 p-2 bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 custom-scrollbar">
                        {availableBackdrops.map((backdrop, idx) => {
                          const isSelected = selectedBackdropPath === backdrop.file_path;
                          const isTextless = !backdrop.iso_639_1 || backdrop.iso_639_1 === 'null' || backdrop.iso_639_1 === 'xx';
                          return (
                            <div
                              key={idx}
                              onClick={() => {
                                setSelectedBackdropPath(backdrop.file_path);
                                setCustomBackdropInput('');
                              }}
                              className={`relative aspect-[16/9] rounded-lg overflow-hidden cursor-pointer transition border bg-black/80 hover:scale-[1.02] group ${
                                isSelected
                                  ? 'border-purple-500 ring-2 ring-purple-500/50 shadow-md'
                                  : 'border-white/10 hover:border-white/30'
                              }`}
                            >
                              <img
                                src={`https://image.tmdb.org/t/p/w500${backdrop.file_path}`}
                                alt={`TMDB Textless Backdrop ${idx + 1}`}
                                className="w-full h-full object-cover"
                              />
                              <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent pointer-events-none" />
                              
                              {/* Selection Indicator */}
                              {isSelected && (
                                <div className="absolute top-1.5 right-1.5 w-5 h-5 rounded-full bg-purple-600 text-white flex items-center justify-center shadow-lg z-10">
                                  <Check size={12} strokeWidth={3} />
                                </div>
                              )}
                              
                              {/* Resolution, Index & Textless Tag */}
                              <div className="absolute bottom-1.5 left-1.5 right-1.5 flex items-center justify-between text-[8px] text-gray-200 pointer-events-none drop-shadow">
                                <div className="flex items-center gap-1">
                                  <span className="font-mono bg-black/60 px-1 py-0.5 rounded text-[8px]">
                                    #{idx + 1}
                                  </span>
                                  {isTextless && (
                                    <span className="font-semibold bg-emerald-950/80 text-emerald-400 border border-emerald-500/30 px-1 py-0.5 rounded text-[7px] uppercase tracking-wider">
                                      Textless
                                    </span>
                                  )}
                                </div>
                                {backdrop.width && backdrop.height && (
                                  <span className="font-mono bg-black/60 px-1 py-0.5 rounded text-[8px]">
                                    {backdrop.width}x{backdrop.height}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="p-4 text-center bg-black/5 dark:bg-white/5 rounded-xl border border-black/10 dark:border-white/10 space-y-1">
                        <p className="text-xs font-semibold text-gray-700 dark:text-gray-300">No backdrops found on TMDB</p>
                        <p className="text-[11px] text-gray-500">
                          Search by TMDB ID or title using the search bar above, or provide a custom image URL below.
                        </p>
                      </div>
                    )}
                  </div>

                  {/* Custom Backdrop URL Input */}
                  <div className="pt-2 border-t border-black/10 dark:border-white/10 space-y-1.5">
                    <label className="block text-gray-600 dark:text-gray-400 text-[10px] font-bold uppercase tracking-wider">
                      Or Custom Backdrop URL
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={customBackdropInput}
                        onChange={(e) => {
                          setCustomBackdropInput(e.target.value);
                          if (e.target.value.trim()) {
                            setSelectedBackdropPath(e.target.value.trim());
                          }
                        }}
                        placeholder="https://example.com/backdrop.jpg"
                        className="flex-1 min-w-0 px-3.5 py-2 rounded-xl bg-black/5 dark:bg-white/5 border border-black/10 dark:border-white/10 text-xs focus:outline-none focus:border-purple-500 text-black dark:text-white"
                      />
                    </div>
                  </div>

                  {/* Apply Backdrop Button */}
                  <button
                    type="button"
                    onClick={() => handleSaveBackdrop()}
                    disabled={savingBackdrop || !selectedBackdropPath}
                    className="w-full py-2.5 px-4 rounded-xl bg-purple-600 hover:bg-purple-700 active:scale-[0.99] text-white font-semibold text-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 shadow-md"
                  >
                    {savingBackdrop ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
                    <span>Apply & Save Image Persistently</span>
                  </button>
                </div>
              )}
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* WebDAV Directory Zip Download Modal */}
      {showZipModal && (
        <ZipDownloadModal
          isOpen={showZipModal}
          onClose={() => setShowZipModal(false)}
          category={category}
          title={cleanName || name}
          showFolderPath={actualFolderOpenlistPath}
          seasonItems={seasonItems}
          token={token}
          user={user}
          colorPalette={colorPalette}
        />
      )}

      {/* Global Search Modal */}
      {showSearchModal && (
        <SearchModal onClose={() => setShowSearchModal(false)} />
      )}
    </div>
  );
}
