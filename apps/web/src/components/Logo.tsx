/** Two strokes that meet in the middle bar of an S: people writing together. */
export function LogoMark({ size = 26 }: { size?: number }) {
  return (
    <svg viewBox="100 100 824 824" width={size} height={size} aria-hidden="true">
      <defs>
        <linearGradient id="logo-ground" x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#4474F2" />
          <stop offset="1" stopColor="#2546B8" />
        </linearGradient>
      </defs>
      <rect x="100" y="100" width="824" height="824" rx="186" fill="url(#logo-ground)" />
      <g fill="none" strokeWidth="128" strokeLinecap="round">
        <path stroke="#fff" d="M696 304H420a104 104 0 0 0 0 208h184" />
        <path stroke="#FFB23E" d="M328 720h276a104 104 0 0 0 0-208H420" />
        <path stroke="#FFE2B0" d="M420 512h184" />
      </g>
    </svg>
  );
}

export function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <div className="logo">
      <LogoMark />
      {!compact && <span>Sangamark</span>}
    </div>
  );
}
