import React, { useEffect, useRef, useState } from 'react';

/**
 * A small animated Santa that sits on the top edge of a container.
 * Place it inside a `relative` parent: the seat line (y = 88 in the SVG)
 * lines up with the parent's top edge, so the legs dangle over its front.
 * Shown only during the Christmas season (1 December – 6 January).
 */

const SEAT_Y = 88;
const VIEW_H = 130;
const VIEW_W = 100;

export const isChristmasSeason = (date = new Date()) => {
  const m = date.getMonth();
  const d = date.getDate();
  return m === 11 || (m === 0 && d <= 6);
};

interface SittingSantaProps {
  width?: number;
  className?: string;
  style?: React.CSSProperties;
}

export const SittingSanta: React.FC<SittingSantaProps> = ({ width = 88, className = '', style }) => {
  const [greeting, setGreeting] = useState(0); // bumps on each click to replay the animation
  const hideTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  if (!isChristmasSeason()) return null;

  const sayHello = () => {
    setGreeting(g => g + 1);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setGreeting(0), 2600);
  };

  const height = (width * VIEW_H) / VIEW_W;
  const seatOffset = (height * SEAT_Y) / VIEW_H;

  return (
    <div
      className={`santa-sitter absolute z-20 ${className}`}
      style={{ width, height, top: -seatOffset, ...style }}
    >
      <style>{`
        .santa-sitter svg { overflow: visible; filter: drop-shadow(0 3px 3px rgba(15, 23, 42, 0.18)); }
        .santa-leg-l { transform-origin: 42px 88px; animation: santa-swing 1.6s ease-in-out infinite; }
        .santa-leg-r { transform-origin: 58px 88px; animation: santa-swing 1.6s ease-in-out infinite reverse; }
        .santa-wave  { transform-origin: 64px 58px; animation: santa-wave 1.2s ease-in-out infinite; }
        .santa-upper { transform-origin: 50px 88px; animation: santa-breathe 3.2s ease-in-out infinite; }
        .santa-pom   { transform-origin: 60px 28px; animation: santa-pom 1.2s ease-in-out infinite; }
        .santa-eyes  { transform-origin: 50px 38px; animation: santa-blink 4.5s infinite; }
        @keyframes santa-swing { 0%, 100% { transform: rotate(-14deg); } 50% { transform: rotate(14deg); } }
        @keyframes santa-wave { 0%, 100% { transform: rotate(-8deg); } 50% { transform: rotate(22deg); } }
        @keyframes santa-breathe { 0%, 100% { transform: translateY(0) rotate(0deg); } 50% { transform: translateY(-1px) rotate(-1.5deg); } }
        @keyframes santa-pom { 0%, 100% { transform: rotate(0deg); } 50% { transform: rotate(9deg); } }
        @keyframes santa-blink { 0%, 92%, 100% { transform: scaleY(1); } 95% { transform: scaleY(0.1); } }
        .santa-button { display: block; padding: 0; border: 0; background: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
        .santa-button:focus-visible { outline: 2px solid #d62828; outline-offset: 4px; border-radius: 12px; }
        .santa-hop { animation: santa-hop 0.5s ease-out; }
        .santa-bubble {
          position: absolute; right: 78%; top: -6px; white-space: nowrap;
          background: #fff; color: #b91c1c; font-weight: 700; font-size: 13px;
          padding: 7px 12px; border-radius: 14px; border: 2px solid #d62828;
          box-shadow: 0 6px 16px rgba(15, 23, 42, 0.18);
          transform-origin: 100% 100%; animation: santa-pop 2.6s ease-out forwards;
          pointer-events: none;
        }
        .santa-bubble::after {
          content: ""; position: absolute; right: -9px; bottom: 6px;
          border: 8px solid transparent; border-left-color: #d62828; border-right: 0;
        }
        @keyframes santa-hop { 0%, 100% { transform: translateY(0); } 35% { transform: translateY(-10px); } 60% { transform: translateY(0); } 80% { transform: translateY(-3px); } }
        @keyframes santa-pop {
          0% { opacity: 0; transform: scale(0.4); }
          12% { opacity: 1; transform: scale(1.08); }
          20% { transform: scale(1); }
          85% { opacity: 1; transform: scale(1); }
          100% { opacity: 0; transform: scale(0.9); }
        }
        @media (prefers-reduced-motion: reduce) {
          .santa-leg-l, .santa-leg-r, .santa-wave, .santa-upper, .santa-pom, .santa-eyes, .santa-hop { animation: none; }
          .santa-bubble { animation: none; }
        }
      `}</style>
      {greeting > 0 && (
        <div key={greeting} className="santa-bubble" role="status">
          Merry Christmas!
        </div>
      )}
      <button type="button" className="santa-button" onClick={sayHello} aria-label="Santa">
      <svg key={greeting} className={greeting > 0 ? 'santa-hop' : undefined} viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} width={width} height={height}>
        {/* Legs dangling over the front of the container */}
        <g className="santa-leg-l">
          <rect x="37" y="84" width="10" height="24" rx="4" fill="#c81e1e" />
          <rect x="36" y="100" width="12" height="4" rx="2" fill="#f8fafc" />
          <rect x="33" y="104" width="15" height="10" rx="4.5" fill="#1f2937" />
        </g>
        <g className="santa-leg-r">
          <rect x="53" y="84" width="10" height="24" rx="4" fill="#c81e1e" />
          <rect x="52" y="100" width="12" height="4" rx="2" fill="#f8fafc" />
          <rect x="52" y="104" width="15" height="10" rx="4.5" fill="#1f2937" />
        </g>

        <g className="santa-upper">
          {/* Resting arm (hand on the edge) */}
          <path d="M36 60 Q28 72 27 85" stroke="#c81e1e" strokeWidth="8" strokeLinecap="round" fill="none" />
          <circle cx="27" cy="82" r="4.6" fill="#f8fafc" />
          <circle cx="26.5" cy="87" r="4.4" fill="#1f2937" />

          {/* Body */}
          <path d="M28 90 Q26 62 38 54 L62 54 Q74 62 72 90 Z" fill="#d62828" />
          <rect x="48" y="56" width="4" height="30" rx="2" fill="#f8fafc" />
          <rect x="29" y="73" width="42" height="6" rx="1.5" fill="#1f2937" />
          <rect x="45" y="72" width="10" height="8" rx="1.5" fill="none" stroke="#fbbf24" strokeWidth="2" />
          <rect x="27" y="84" width="46" height="7" rx="3.5" fill="#f8fafc" />

          {/* Waving arm */}
          <g className="santa-wave">
            <path d="M63 59 Q74 52 80 40" stroke="#c81e1e" strokeWidth="8" strokeLinecap="round" fill="none" />
            <circle cx="80" cy="41" r="4.6" fill="#f8fafc" />
            <circle cx="82" cy="35.5" r="4.6" fill="#1f2937" />
          </g>

          {/* Head */}
          <circle cx="50" cy="40" r="12" fill="#f6c9a0" />
          <circle cx="42" cy="43" r="2.3" fill="#f4a3a3" opacity="0.75" />
          <circle cx="58" cy="43" r="2.3" fill="#f4a3a3" opacity="0.75" />
          <g className="santa-eyes">
            <ellipse cx="45.5" cy="38" rx="1.4" ry="1.6" fill="#1f2937" />
            <ellipse cx="54.5" cy="38" rx="1.4" ry="1.6" fill="#1f2937" />
          </g>

          {/* Beard & moustache */}
          <path d="M37 42 Q35 61 50 65 Q65 61 63 42 Q57 49 50 48 Q43 49 37 42 Z" fill="#f8fafc" stroke="#e2e8f0" strokeWidth="0.8" />
          <ellipse cx="45.5" cy="46.5" rx="5" ry="2.6" fill="#f8fafc" stroke="#e2e8f0" strokeWidth="0.6" />
          <ellipse cx="54.5" cy="46.5" rx="5" ry="2.6" fill="#f8fafc" stroke="#e2e8f0" strokeWidth="0.6" />
          <circle cx="50" cy="44" r="2.3" fill="#e8957a" />

          {/* Hat */}
          <path d="M38 31 C40 14 60 8 74 21 L70 26 C65 20 61 22 62 31 Z" fill="#d62828" />
          <rect x="36" y="27" width="28" height="7" rx="3.5" fill="#f8fafc" />
          <g className="santa-pom">
            <circle cx="73" cy="24" r="4.2" fill="#f8fafc" />
          </g>
        </g>
      </svg>
      </button>
    </div>
  );
};

export default SittingSanta;
