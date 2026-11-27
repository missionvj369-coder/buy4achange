import React, { useState, useEffect, useRef } from 'react';
import { ShieldCheck, ArrowUpRight, Share2, Store, MapPin, Leaf, HeartHandshake, Sparkles } from 'lucide-react';
import { Cause } from '../types.ts';

interface HeroBannerProps {
  causes: Cause[];
  selectedCauseId: string | null;
  onSelectCause: (id: string | null) => void;
  onScrollToCatalog: () => void;
  onScrollToShop?: () => void;
  onOpenMissionDoc?: (causeId: string) => void;
  onOpenLedger?: () => void;
  onOpenReferEarn?: () => void;
  onOpenSellerPortal?: () => void;
  onOpenIndiaMap?: () => void;
}

const CONSCIOUS_COMMERCE_SCENES = [
  {
    id: 'conscious-commerce',
    image: '/hero/hero-01-conscious-commerce.jpg',
    alt: 'Conscious Commerce 3D Living Botanical & Handloom Vessel',
    captionLeftBold: 'CONSCIOUS COMMERCE',
    captionLeftRest: 'TURNS EVERYDAY SPENDING INTO VERIFIED NATIONAL IMPACT',
    captionRightTop: 'ZERO-CHEMICAL',
    captionRightBold: '100% VERIFIED',
    captionRightBottom: 'LIVING INDIA ECOSYSTEM',
  },
  {
    id: 'living-earth',
    image: '/hero/hero-02-earth.jpg',
    alt: 'Living Earth Sacred Banyan 3D Sculpture',
    captionLeftBold: 'PURPOSEFUL SPEND',
    captionLeftRest: 'EVERY ORDER FUNDS LIVING SOIL, WATER & ARTISANS',
    captionRightTop: 'DISCOVER',
    captionRightBold: '08 LIVING INDIA',
    captionRightBottom: 'NATIONAL MISSIONS',
  },
  {
    id: 'indian-craft',
    image: '/hero/hero-03-lotus.jpg',
    alt: 'Indian Craftsmanship Emerald Lotus 3D Vessel',
    captionLeftBold: 'DIRECT FROM MAKERS',
    captionLeftRest: 'UNITING WOMEN SHGs, FARMER FPOs & PURE ARTISANS',
    captionRightTop: 'OPEN LEDGER',
    captionRightBold: '22+1 INDIAN',
    captionRightBottom: 'LANGUAGES & REGIONS',
  },
];

const BOKEH_MOTES = [
  { left: '14%', top: '42%', size: 3.5, delay: '0s' },
  { left: '24%', top: '36%', size: 2.5, delay: '1.2s' },
  { left: '76%', top: '34%', size: 3.5, delay: '0.8s' },
  { left: '84%', top: '50%', size: 2.5, delay: '1.9s' },
  { left: '66%', top: '22%', size: 3.5, delay: '3.1s' },
];

export const HeroBanner: React.FC<HeroBannerProps> = ({
  causes,
  onOpenLedger,
  onOpenReferEarn,
  onOpenSellerPortal,
  onOpenIndiaMap,
}) => {
  const [sceneIdx, setSceneIdx] = useState(0);
  const stageRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number>(0);
  const totalRaised = causes.reduce((sum, c) => sum + (c.raised_amount || 0), 0);

  const switchScene = () => setSceneIdx((i) => (i + 1) % CONSCIOUS_COMMERCE_SCENES.length);

  // Spacebar switches the 3D Conscious Commerce centerpiece
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        setSceneIdx((i) => (i + 1) % CONSCIOUS_COMMERCE_SCENES.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Zero-Re-Render GPU Parallax (disabled automatically on touch / low-end / reduced-motion devices)
  const handlePointerMove = (e: React.PointerEvent<HTMLElement>) => {
    if (e.pointerType !== 'mouse') return;
    if (typeof window !== 'undefined') {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      if ((navigator.hardwareConcurrency || 4) < 4) return;
    }
    const el = stageRef.current;
    if (!el) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      el.style.transform = `translate3d(${(-nx * 14).toFixed(1)}px, ${(-ny * 9).toFixed(1)}px, 0)`;
    });
  };

  const handlePointerLeave = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    if (stageRef.current) stageRef.current.style.transform = 'translate3d(0, 0, 0)';
  };

  const scene = CONSCIOUS_COMMERCE_SCENES[sceneIdx];

  return (
    <>
      <section
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        className="relative w-full h-[100svh] min-h-[620px] max-h-[920px] overflow-hidden flex flex-col justify-between bg-[#063825]"
        style={{
          backgroundImage:
            'radial-gradient(ellipse 68% 64% at 50% 48%, #0E6946 0%, #07412B 52%, #02160E 96%)',
        }}
      >
        {/* Diagonal White-Hot Studio Light Bar Behind Subject */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute right-[-6%] top-[44%] w-[44vw] h-[14px] sm:h-[18px] bg-white/95 rotate-[17deg] shadow-[0_0_24px_6px_rgba(52,211,153,0.55)] z-10 opacity-85"
        />

        {/* Lightweight Ambient Bokeh Dust Motes (desktop only to keep low-end phones ultra-fast) */}
        <div aria-hidden="true" className="hidden sm:block pointer-events-none absolute inset-0 z-20 overflow-hidden">
          {BOKEH_MOTES.map((m, idx) => (
            <span
              key={idx}
              className="mote-dot absolute rounded-full bg-white"
              style={{
                left: m.left,
                top: m.top,
                width: `${m.size}px`,
                height: `${m.size}px`,
                animationDelay: m.delay,
              }}
            />
          ))}
        </div>

        {/* MASSIVE MONUMENTAL HIGH-CONTRAST DISPLAY WORDMARK */}
        <div className="relative z-10 pt-24 sm:pt-28 px-3 sm:px-8 w-full flex justify-center select-none pointer-events-none">
          <h1 className="heading-future font-extrabold text-[10.5vw] sm:text-[8.6vw] xl:text-[118px] leading-[0.88] tracking-[-0.04em] whitespace-nowrap drop-shadow-[0_12px_28px_rgba(0,0,0,0.55)]">
            Buy4AChange<sup className="text-[4vw] sm:text-[3.4vw] xl:text-[46px] font-semibold align-super text-emerald-300">®</sup>INDIA
          </h1>
        </div>

        {/* FAR-LEFT & FAR-RIGHT OUTER FLANK CAPTIONS — HIGH-CONTRAST CRISP LEGIBILITY */}
        <div className="relative z-30 max-w-[1440px] w-full mx-auto px-4 sm:px-10 flex items-start justify-between gap-4 pointer-events-none mt-2 sm:mt-4">
          <div className="text-[10px] sm:text-xs font-mono uppercase leading-[1.45] tracking-[0.08em] text-white/90 max-w-[155px] sm:max-w-[235px] drop-shadow-[0_2px_8px_rgba(0,0,0,0.85)]">
            <strong className="font-extrabold text-emerald-300">{scene.captionLeftBold}</strong>{' '}
            <span className="font-semibold text-white/90">{scene.captionLeftRest}</span>
          </div>

          <div className="text-[10px] sm:text-xs font-mono uppercase leading-[1.45] tracking-[0.08em] text-white/90 text-right max-w-[155px] sm:max-w-[220px] drop-shadow-[0_2px_8px_rgba(0,0,0,0.85)]">
            <div className="font-semibold text-white/80">{scene.captionRightTop}</div>
            <div className="font-extrabold text-emerald-300">{scene.captionRightBold}</div>
            <div className="font-semibold text-white/80">{scene.captionRightBottom}</div>
          </div>
        </div>

        {/* FULL-BLEED SEAMLESS 3D CONSCIOUS COMMERCE CENTERPIECE (ULTRA-FAST 51KB OPTIMIZED) */}
        <div className="absolute inset-x-0 bottom-0 top-[20%] sm:top-[17%] z-20 flex items-end justify-center pointer-events-none overflow-hidden">
          <div
            ref={stageRef}
            className="relative w-full max-w-[760px] h-full flex items-end justify-center transition-transform duration-200 ease-out"
          >
            <img
              key={scene.id}
              src={scene.image}
              alt={scene.alt}
              decoding="async"
              fetchPriority="high"
              className="w-full h-full object-contain object-bottom select-none"
              style={{
                WebkitMaskImage:
                  'radial-gradient(ellipse 68% 76% at 50% 58%, #000 54%, rgba(0,0,0,0.65) 75%, transparent 95%)',
                maskImage:
                  'radial-gradient(ellipse 68% 76% at 50% 58%, #000 54%, rgba(0,0,0,0.65) 75%, transparent 95%)',
              }}
            />
          </div>
        </div>

        {/* Bottom Edge Studio Ground Fade */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-36 bg-gradient-to-t from-[#02140D] via-[#02140D]/60 to-transparent z-20"
        />

        {/* BOTTOM HUD BAR — HIGHLIGHTING REFER & EARN + SELL WITH US + 3D SWITCHER */}
        <div className="relative z-30 max-w-[1440px] w-full mx-auto px-4 sm:px-10 pb-6 sm:pb-8 flex flex-wrap items-center justify-between gap-3">
          {/* Bottom-Left: Highlighted REFER & EARN + SELL WITH US Pills */}
          <div className="flex flex-wrap items-center gap-2">
            {onOpenReferEarn && (
              <button
                type="button"
                onClick={onOpenReferEarn}
                className="inline-flex items-center space-x-2.5 pl-4 pr-1.5 py-1.5 rounded-full bg-emerald-400 hover:bg-white text-black text-[10px] font-mono uppercase tracking-[0.14em] font-extrabold shadow-lg transition-colors"
              >
                <span>REFER &amp; EARN 5%</span>
                <span className="w-7 h-7 rounded-full bg-black text-emerald-300 flex items-center justify-center">
                  <Share2 className="w-3.5 h-3.5" />
                </span>
              </button>
            )}

            {onOpenSellerPortal && (
              <button
                type="button"
                onClick={onOpenSellerPortal}
                className="pill-hape-cta border-amber-300/45 hover:border-amber-300"
              >
                <span className="text-amber-200">SELL WITH US</span>
                <span className="pill-hape-circle bg-amber-300 text-black">
                  <Store className="w-3.5 h-3.5" />
                </span>
              </button>
            )}
          </div>

          {/* Bottom-Center: Sculpted Beveled Keycap Switcher + Scroll Cue */}
          <div className="flex flex-col items-center space-y-1.5">
            <div className="hidden sm:flex items-center space-x-2.5 text-[10px] font-mono uppercase tracking-[0.16em] text-white/80">
              <span>PRESS</span>
              <button type="button" onClick={switchScene} className="keycap-3d">
                SPACE
              </button>
              <span>TO SWITCH</span>
            </div>
            <button
              type="button"
              onClick={switchScene}
              className="sm:hidden keycap-3d text-[9px] px-4 py-1.5"
            >
              SWITCH 3D
            </button>
            <div className="hidden lg:flex items-center space-x-2 text-[11px] text-white/70">
              <span className="w-4 h-6 rounded-full border border-white/45 flex justify-center pt-1">
                <span className="w-1 h-1.5 rounded-full bg-white scroll-dot-anim" />
              </span>
              <span>Scroll to explore.</span>
            </div>
          </div>

          {/* Bottom-Right: 3D INDIA LIVE MAP + IMPACT LEDGER + 5 Dots */}
          <div className="hidden sm:flex items-center space-x-4 text-[10px] font-mono uppercase tracking-[0.16em] text-white/85">
            {onOpenIndiaMap && (
              <button
                type="button"
                onClick={onOpenIndiaMap}
                className="pill-hape-cta border-emerald-400/40"
              >
                <span>3D INDIA MAP</span>
                <span className="pill-hape-circle">
                  <MapPin className="w-3.5 h-3.5" />
                </span>
              </button>
            )}
            {onOpenLedger && (
              <button
                type="button"
                onClick={onOpenLedger}
                className="hover:text-emerald-300 inline-flex items-center space-x-1 font-bold transition-colors"
              >
                <span>LEDGER</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            )}
            <div className="flex items-center space-x-1" aria-hidden="true">
              {[0, 1, 2, 3, 4].map((dot) => (
                <span
                  key={dot}
                  className={`w-1 h-1 rounded-full ${
                    dot === sceneIdx ? 'bg-emerald-300' : 'bg-white/40'
                  }`}
                />
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* CONSCIOUS COMMERCE MANIFESTO + HIGH-ATTENTION ACTION RAIL */}
      <section className="w-full bg-[#02120B] border-y border-white/10">
        <div className="max-w-[1380px] mx-auto px-4 sm:px-8 lg:px-10 py-10 space-y-6">
          {/* What Is Conscious Commerce — 3 Crisp Pillars */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-end pb-6 border-b border-white/10">
            <div className="lg:col-span-5 space-y-2">
              <div className="text-[10px] font-mono uppercase tracking-[0.22em] text-emerald-400 font-bold">
                THE NEW ECONOMIC STANDARD
              </div>
              <h2 className="heading-future font-extrabold uppercase text-2xl sm:text-4xl leading-[0.98]">
                WHAT IS CONSCIOUS
                <br />
                COMMERCE?
              </h2>
            </div>
            <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-4 bg-white/[0.03] border border-white/10 space-y-1.5">
                <Leaf className="w-4 h-4 text-emerald-400" />
                <div className="font-display font-bold uppercase text-xs text-white">
                  Zero-Chemical Purity
                </div>
                <p className="text-[11px] text-white/60 leading-relaxed">
                  Every product is lab-audited &amp; certified toxin-free, direct from Indian makers &amp; SHGs.
                </p>
              </div>
              <div className="p-4 bg-white/[0.03] border border-white/10 space-y-1.5">
                <Sparkles className="w-4 h-4 text-emerald-400" />
                <div className="font-display font-bold uppercase text-xs text-white">
                  Purposeful Daily Spend
                </div>
                <p className="text-[11px] text-white/60 leading-relaxed">
                  No extra donation cost — routine shopping automatically funds 8 Living India missions.
                </p>
              </div>
              <div className="p-4 bg-white/[0.03] border border-white/10 space-y-1.5">
                <HeartHandshake className="w-4 h-4 text-emerald-400" />
                <div className="font-display font-bold uppercase text-xs text-white">
                  Shared Prosperity
                </div>
                <p className="text-[11px] text-white/60 leading-relaxed">
                  Fair maker payouts, 5% community referral income &amp; open public ledger transparency.
                </p>
              </div>
            </div>
          </div>

          {/* 3 Highlighted Growth & Impact Action Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {onOpenReferEarn && (
              <button
                type="button"
                onClick={onOpenReferEarn}
                className="group text-left p-5 bg-gradient-to-br from-emerald-950/90 to-[#031C13] border border-emerald-400/35 hover:border-emerald-300 transition-colors flex items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="inline-flex items-center space-x-1.5 text-[10px] font-mono uppercase tracking-[0.18em] text-emerald-300 font-bold">
                    <span className="live-dot" />
                    <span>EARN 5% INCOME</span>
                  </div>
                  <div className="font-display font-extrabold uppercase text-base sm:text-lg text-white">
                    REFER &amp; EARN ON SOCIALS
                  </div>
                  <div className="text-xs text-white/60">
                    Share Conscious Commerce links &amp; withdraw verified income via UPI.
                  </div>
                </div>
                <span className="w-10 h-10 rounded-full bg-emerald-400 group-hover:bg-white text-black flex items-center justify-center shrink-0 transition-colors">
                  <ArrowUpRight className="w-5 h-5" />
                </span>
              </button>
            )}

            {onOpenSellerPortal && (
              <button
                type="button"
                onClick={onOpenSellerPortal}
                className="group text-left p-5 bg-gradient-to-br from-amber-950/45 via-[#062419] to-[#031710] border border-amber-300/35 hover:border-amber-300 transition-colors flex items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="inline-flex items-center space-x-1.5 text-[10px] font-mono uppercase tracking-[0.18em] text-amber-300 font-bold">
                    <Store className="w-3 h-3" />
                    <span>MANUFACTURERS · SHGs · FPOs</span>
                  </div>
                  <div className="font-display font-extrabold uppercase text-base sm:text-lg text-white">
                    SELL WITH BUY4ACHANGE
                  </div>
                  <div className="text-xs text-white/60">
                    Upload Quality &amp; Zero-Chemical certificates to reach conscious buyers.
                  </div>
                </div>
                <span className="w-10 h-10 rounded-full bg-amber-300 group-hover:bg-white text-black flex items-center justify-center shrink-0 transition-colors">
                  <ArrowUpRight className="w-5 h-5" />
                </span>
              </button>
            )}

            {onOpenIndiaMap && (
              <button
                type="button"
                onClick={onOpenIndiaMap}
                className="group text-left p-5 bg-gradient-to-br from-cyan-950/45 via-[#052319] to-[#031710] border border-cyan-300/30 hover:border-cyan-300 transition-colors flex items-center justify-between gap-4"
              >
                <div className="space-y-1">
                  <div className="inline-flex items-center space-x-1.5 text-[10px] font-mono uppercase tracking-[0.18em] text-cyan-300 font-bold">
                    <ShieldCheck className="w-3 h-3" />
                    <span>₹{Math.round(totalRaised).toLocaleString('en-IN')} LIVE VERIFIED</span>
                  </div>
                  <div className="font-display font-extrabold uppercase text-base sm:text-lg text-white">
                    3D INDIA LIVE MAP
                  </div>
                  <div className="text-xs text-white/60">
                    Track real-time missions, verified makers &amp; GPS field audits live.
                  </div>
                </div>
                <span className="w-10 h-10 rounded-full bg-white group-hover:bg-emerald-300 text-black flex items-center justify-center shrink-0 transition-colors">
                  <MapPin className="w-4 h-4" />
                </span>
              </button>
            )}
          </div>
        </div>
      </section>
    </>
  );
};
