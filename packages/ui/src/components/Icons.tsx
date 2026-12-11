import type { SVGProps } from 'react';

export interface IconProps { size?: number; className?: string }

type IconBase = SVGProps<SVGSVGElement>;

/** 统一的图标基础属性:描边风格、round 端点与转角 */
const base = (n: number): IconBase => ({
  width: n,
  height: n,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round',
  strokeLinejoin: 'round'
});

export const IconChat = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><path d='M20 12a7 7 0 01-7 7H8l-4 3v-5.2A7 7 0 018 5h5a7 7 0 017 7z'/></svg>
);
export const IconSkill = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><path d='M4 7h16M4 12h10M4 17h7'/><circle cx='18.5' cy='16.5' r='2.5'/></svg>
);
export const IconMemory = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><path d='M12 4a4 4 0 014 4v1a4 4 0 01-4 4H9a3 3 0 01-3-3V7a3 3 0 013-3z'/><path d='M9 13v2a4 4 0 004 4h1'/></svg>
);
export const IconClock = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><circle cx='12' cy='12' r='8'/><path d='M12 7v5l3 2'/></svg>
);
export const IconGateway = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><path d='M9 3v6M15 3v6M6 9h12v3a6 6 0 01-12 0zM12 18v3'/></svg>
);
export const IconSettings = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><circle cx='12' cy='12' r='3.2'/><path d='M12 3v2.2M12 18.8V21M21 12h-2.2M5.2 12H3M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6M18.4 18.4l-1.6-1.6M7.2 7.2L5.6 5.6'/></svg>
);
export const IconSpark = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><path d='M12 3l1.9 5.4L19 10l-5.1 1.6L12 17l-1.9-5.4L5 10l5.1-1.6z'/></svg>
);
export const IconPlus = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2.2}><path d='M12 5v14M5 12h14'/></svg>
);
export const IconSearch = ({ size = 14 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.9}><circle cx='11' cy='11' r='6.5'/><path d='M16 16l4.5 4.5'/></svg>
);
export const IconChevron = ({ size = 12 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2}><path d='M6 9l6 6 6-6'/></svg>
);
export const IconFile = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><path d='M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z'/><path d='M14 3v5h5'/></svg>
);
export const IconTerminal = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><rect x='3' y='4' width='18' height='16' rx='2'/><path d='M7 9l3 3-3 3M13 15h4'/></svg>
);
export const IconCode = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><path d='M9 7l-5 5 5 5M15 7l5 5-5 5'/></svg>
);
export const IconGlobe = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><circle cx='12' cy='12' r='8.5'/><path d='M3.5 12h17M12 3.5c2.2 2.4 3.3 5.4 3.3 8.5S14.2 18.1 12 20.5c-2.2-2.4-3.3-5.4-3.3-8.5S9.8 5.9 12 3.5z'/></svg>
);
export const IconFolder = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><path d='M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2z'/></svg>
);
export const IconDoc = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><path d='M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z'/><path d='M8 13h8M8 17h5'/></svg>
);
export const IconShield = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><path d='M12 3l7 3v6c0 4.5-3 8-7 9-4-1-7-4.5-7-9V6z'/><path d='M9.5 12l1.8 1.8L15 10'/></svg>
);
export const IconMic = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}><rect x='9' y='3' width='6' height='11' rx='3'/><path d='M5 11a7 7 0 0014 0M12 18v3'/></svg>
);
export const IconSend = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2}><path d='M4 12l16-8-6 8 6 8z'/></svg>
);
export const IconBrain = ({ size = 13 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.8}>
    <path d='M12 4a4 4 0 014 4v1a4 4 0 01-4 4H9a3 3 0 01-3-3V7a3 3 0 013-3z'/>
    <path d='M9 13v2a4 4 0 004 4h1'/>
  </svg>
);
export const IconPanel = ({ size = 16 }: IconProps) => (
  <svg {...base(size)} strokeWidth={1.7}>
    <rect x='3' y='4' width='18' height='16' rx='2'/>
    <path d='M14 4v16'/>
  </svg>
);
export const IconOk = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2.2}><path d='M4 12.5l5 5L20 6.5'/></svg>
);
export const IconRunning = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2.2}><path d='M12 3a9 9 0 109 9'/><path d='M21 3v6h-6'/></svg>
);
export const IconWarn = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2.2}><path d='M12 3.5l9 16H3z'/><path d='M12 10v4M12 17h.01'/></svg>
);
export const IconArrowUp = ({ size = 15 }: IconProps) => (
  <svg {...base(size)} strokeWidth={2.1}><path d='M12 19V5M6 11l6-6 6 6'/></svg>
);

export const IconSun = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}>
    <circle cx='12' cy='12' r='4'/>
    <path d='M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4'/>
  </svg>
);

export const IconMoon = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}><path d='M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z'/></svg>
);

export const IconSidebar = ({ size = 16 }: IconProps) => (
  <svg {...base(size)}>
    <rect x='3' y='4' width='18' height='16' rx='2'/>
    <path d='M9 4v16'/>
  </svg>
);

export const IconUser = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}>
    <circle cx='12' cy='8' r='3.6'/>
    <path d='M5 20c1.2-3.4 3.9-5 7-5s5.8 1.6 7 5'/>
  </svg>
);

export const IconHand = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}>
    <path d='M8 13V5.5a1.5 1.5 0 013 0V12'/>
    <path d='M11 12V4.5a1.5 1.5 0 013 0V12'/>
    <path d='M14 12V6a1.5 1.5 0 013 0v7'/>
    <path d='M8 13c-1.5 0-2.5 1-3 2.5C4.5 17 5 20 6.5 21c1 .7 2.3.5 3.5 0L17 17.5c1-.6 1.5-1.6 1.5-2.7V9'/>
  </svg>
);

export const IconBang = ({ size = 19 }: IconProps) => (
  <svg {...base(size)}><circle cx='12' cy='12' r='8.5'/><path d='M12 7.5v5M12 16h.01'/></svg>
);

