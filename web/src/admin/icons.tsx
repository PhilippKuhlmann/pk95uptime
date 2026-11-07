import type { ReactNode } from 'react';

type IconProps = { size?: number; className?: string };

function make(paths: ReactNode, filled = false) {
  return function Icon({ size = 20, className }: IconProps) {
    return (
      <svg
        className={className}
        width={`${size / 16}rem`}
        height={`${size / 16}rem`}
        viewBox="0 0 24 24"
        fill={filled ? 'currentColor' : 'none'}
        stroke={filled ? 'none' : 'currentColor'}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {paths}
      </svg>
    );
  };
}

export const IconPulse = make(<path d="M2.5 12.5h4.2l2.6-7 4.6 13 2.7-6h4.9" />);
export const IconBell = make(
  <>
    <path d="M6 9.5a6 6 0 1 1 12 0c0 5.2 2.2 6.8 2.2 6.8H3.8S6 14.7 6 9.5Z" />
    <path d="M10 20a2.2 2.2 0 0 0 4 0" />
  </>,
);
export const IconGlobe = make(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18M12 3c2.6 2.5 3.9 5.5 3.9 9s-1.3 6.5-3.9 9c-2.6-2.5-3.9-5.5-3.9-9S9.4 5.5 12 3Z" />
  </>,
);
export const IconPerson = make(
  <>
    <circle cx="12" cy="8" r="4" />
    <path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" />
  </>,
);
export const IconPlus = make(<path d="M12 5v14M5 12h14" />);
export const IconSearch = make(
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </>,
);
export const IconChevronLeft = make(<path d="m14.5 5-7 7 7 7" />);
export const IconChevronRight = make(<path d="m9.5 5 7 7-7 7" />);
export const IconChevronDown = make(<path d="m5 9.5 7 7 7-7" />);
export const IconPencil = make(<path d="M4 20l1-4.5L16.3 4.2a1.8 1.8 0 0 1 2.5 0l1 1a1.8 1.8 0 0 1 0 2.5L8.5 19 4 20Z" />);
export const IconPause = make(<path d="M8.5 5v14M15.5 5v14" />);
export const IconPlay = make(<path d="M7 4.8v14.4a.8.8 0 0 0 1.2.7l11.5-7.2a.8.8 0 0 0 0-1.4L8.2 4.1A.8.8 0 0 0 7 4.8Z" />);
export const IconRefresh = make(
  <>
    <path d="M20 12a8 8 0 1 1-2.5-5.8" />
    <path d="M20.5 3v4.5H16" />
  </>,
);
export const IconTrash = make(
  <>
    <path d="M4 6.5h16M9.5 6.5V4.8a.8.8 0 0 1 .8-.8h3.4a.8.8 0 0 1 .8.8v1.7" />
    <path d="m6 6.5.9 12.7a1 1 0 0 0 1 .8h8.2a1 1 0 0 0 1-.8l.9-12.7M10 10.5v6M14 10.5v6" />
  </>,
);
export const IconCopy = make(
  <>
    <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2.2" />
    <path d="M15.5 8.5V6.2A2.2 2.2 0 0 0 13.3 4H6.2A2.2 2.2 0 0 0 4 6.2v7.1a2.2 2.2 0 0 0 2.2 2.2h2.3" />
  </>,
);
export const IconCheck = make(<path d="m5 12.5 4.5 4.5L19 7.5" />);
export const IconClose = make(<path d="m6.5 6.5 11 11m0-11-11 11" />);
export const IconExternal = make(
  <>
    <path d="M9 5H6.2A2.2 2.2 0 0 0 4 7.2v10.6A2.2 2.2 0 0 0 6.2 20h10.6a2.2 2.2 0 0 0 2.2-2.2V15" />
    <path d="M13.5 4H20v6.5M20 4l-9 9" />
  </>,
);
export const IconArrowUp = make(<path d="M12 19V5M6 11l6-6 6 6" />);
export const IconArrowDown = make(<path d="M12 5v14M6 13l6 6 6-6" />);
export const IconMinus = make(<path d="M5 12h14" />);
export const IconOffline = make(
  <>
    <path d="M3 3l18 18" />
    <path d="M8.5 15.5a5 5 0 0 1 3.5-1.4c1 0 1.9.3 2.7.8M5 11.5a10 10 0 0 1 4.2-2.6M19 11.5a10 10 0 0 0-6-2.9M1.8 8a15 15 0 0 1 4-2.8M22.2 8A15 15 0 0 0 11 4.1" />
  </>,
);

// Monitor types
export const IconServer = make(
  <>
    <rect x="3.5" y="4" width="17" height="7" rx="2" />
    <rect x="3.5" y="13" width="17" height="7" rx="2" />
    <path d="M7.5 7.5h.01M7.5 16.5h.01" />
  </>,
);
export const IconSignal = make(
  <>
    <circle cx="12" cy="12" r="1.5" />
    <path d="M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.5 18.5a9.2 9.2 0 0 1 0-13M18.5 5.5a9.2 9.2 0 0 1 0 13" />
  </>,
);
export const IconDns = make(
  <>
    <rect x="9" y="3.5" width="6" height="5" rx="1.2" />
    <rect x="3" y="15.5" width="6" height="5" rx="1.2" />
    <rect x="15" y="15.5" width="6" height="5" rx="1.2" />
    <path d="M12 8.5V12M6 15.5V13a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v2.5" />
  </>,
);
export const IconHeartbeat = make(
  <>
    <path d="M12 3.5v9M8 9l4 4 4-4" />
    <path d="M4 15v3a2.5 2.5 0 0 0 2.5 2.5h11A2.5 2.5 0 0 0 20 18v-3" />
  </>,
);
export const IconLock = make(
  <>
    <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
    <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
  </>,
);

// Channel types. Deliberately generic pictograms, no third-party logos.
export const IconPaperPlane = make(<path d="M21 3.5 10.5 14M21 3.5l-6.5 17-4-6.5-6.5-4 17-6.5Z" />);
export const IconChat = make(
  <path d="M12 4c5 0 9 3.3 9 7.5S17 19 12 19c-1 0-2-.1-2.9-.4L4.5 20.5l1.2-3.9C4 15.2 3 13.4 3 11.5 3 7.3 7 4 12 4Z" />,
);
export const IconHash = make(<path d="M5 9h15M4 15h15M10 4 8 20M16 4l-2 16" />);
export const IconMail = make(
  <>
    <rect x="3" y="5" width="18" height="14" rx="2.5" />
    <path d="m4 7.5 8 6 8-6" />
  </>,
);
