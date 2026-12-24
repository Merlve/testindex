import { useEffect, useRef } from 'react';
import { useSnowfall } from '../context/SnowfallContext';
import { useIsDarkMode } from '../utils/colorExtractor';

interface Snowflake {
  x: number;
  y: number;
  radius: number;
  speedY: number;
  driftSpeed: number;
  swayAmp: number;
  swayFreq: number;
  phase: number;
  opacity: number;
  soft: boolean;
}

function createFlake(width: number, height: number, scatterY: boolean): Snowflake {
  const depth = Math.random(); // 0 (far/small) to 1 (near/large)
  return {
    x: Math.random() * width,
    y: scatterY ? Math.random() * height : -12 - Math.random() * 40,
    radius: 1.1 + depth * 3.1,
    speedY: 0.225 + depth * 0.575,
    driftSpeed: (Math.random() - 0.5) * 0.125,
    swayAmp: 0.125 + depth * 0.375,
    swayFreq: 0.002 + Math.random() * 0.005,
    phase: Math.random() * Math.PI * 2,
    opacity: 0.35 + depth * 0.55,
    soft: depth > 0.68,
  };
}

export default function SnowfallOverlay() {
  const { enabled } = useSnowfall();
  const isDark = useIsDarkMode();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDarkRef = useRef(isDark);

  useEffect(() => {
    isDarkRef.current = isDark;
  }, [isDark]);

  useEffect(() => {
    if (!enabled) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let width = window.innerWidth;
    let height = window.innerHeight;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let flakes: Snowflake[] = [];
    let rafId: number | null = null;
    let tick = 0;
    let lastTime = performance.now();

    const targetFlakeCount = (w: number) => {
      if (w < 480) return 21;
      if (w < 900) return 30;
      return 42;
    };

    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const desired = targetFlakeCount(width);
      if (flakes.length === 0) {
        flakes = Array.from({ length: desired }, () => createFlake(width, height, true));
      } else if (flakes.length < desired) {
        for (let i = flakes.length; i < desired; i++) {
          flakes.push(createFlake(width, height, true));
        }
      } else if (flakes.length > desired) {
        flakes.length = desired;
      }
    };

    const drawFrame = () => {
      ctx.clearRect(0, 0, width, height);
      const dark = isDarkRef.current;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        const alpha = dark ? f.opacity : Math.min(0.85, f.opacity * 0.9);

        if (f.soft) {
          const grad = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.radius * 2.1);
          if (dark) {
            grad.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
            grad.addColorStop(0.55, `rgba(224, 242, 254, ${alpha * 0.55})`);
            grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
          } else {
            grad.addColorStop(0, `rgba(125, 175, 220, ${alpha * 0.65})`);
            grad.addColorStop(0.55, `rgba(186, 218, 245, ${alpha * 0.35})`);
            grad.addColorStop(1, 'rgba(186, 218, 245, 0)');
          }
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.radius * 2.1, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = dark
            ? `rgba(255, 255, 255, ${alpha})`
            : `rgba(130, 178, 220, ${alpha * 0.72})`;
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const step = (now: number) => {
      const dt = Math.min((now - lastTime) / 16.6667, 2.5);
      lastTime = now;
      tick += dt;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.speedY * dt;
        f.x += (Math.sin(tick * f.swayFreq * 10 + f.phase) * f.swayAmp + f.driftSpeed) * dt;

        if (f.y > height + 16) {
          flakes[i] = createFlake(width, height, false);
        } else if (f.x < -16) {
          f.x = width + 12;
        } else if (f.x > width + 16) {
          f.x = -12;
        }
      }

      drawFrame();
      rafId = window.requestAnimationFrame(step);
    };

    const startLoop = () => {
      if (prefersReducedMotion || rafId !== null || document.visibilityState === 'hidden') return;
      lastTime = performance.now();
      rafId = window.requestAnimationFrame(step);
    };

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        stopLoop();
      } else {
        startLoop();
      }
    };

    resize();
    drawFrame();
    startLoop();

    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      stopLoop();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', handleVisibility);
      ctx.clearRect(0, 0, width, height);
    };
  }, [enabled]);

  if (!enabled) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="fixed inset-0 z-[35] pointer-events-none select-none"
    />
  );
}
