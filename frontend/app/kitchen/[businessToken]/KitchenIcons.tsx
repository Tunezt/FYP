/** Kitchen-only inline icons matching frontend/components/icons.tsx
 * (24px grid, 1.7px stroke, rounded caps). Kept local to avoid touching shared files. */

type IconProps = { className?: string };

function Svg({ children, className }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ?? "h-5 w-5"}
      aria-hidden
    >
      {children}
    </svg>
  );
}

export const IconVolumeOn = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
    <path d="M18.3 6a8.5 8.5 0 0 1 0 12" />
  </Svg>
);

export const IconVolumeOff = (p: IconProps) => (
  <Svg {...p}>
    <path d="M11 5.5 6.5 9H3.5v6h3L11 18.5v-13Z" />
    <path d="m16 9.5 5 5M21 9.5l-5 5" />
  </Svg>
);

export const IconBag = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.5 8.5h13l-1 11a1.5 1.5 0 0 1-1.5 1.4H8a1.5 1.5 0 0 1-1.5-1.4l-1-11Z" />
    <path d="M9 8.5V7a3 3 0 0 1 6 0v1.5" />
  </Svg>
);

export const IconUtensils = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6.5 4v6a2.5 2.5 0 0 0 5 0V4" />
    <path d="M9 4v16" />
    <path d="M16.5 4v16" />
    <path d="M16.5 4c1.9.4 3 2.1 3 4.3 0 1.9-1 3.3-3 3.7" />
  </Svg>
);

export const IconScooter = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="6.5" cy="17.5" r="2.5" />
    <circle cx="17.5" cy="17.5" r="2.5" />
    <path d="M9 17.5h4.5l2.5-6h-4l-1.5 3H6.5" />
    <path d="M14.5 7.5h2.5l1.5 4" />
    <path d="M5.5 11.5h4" />
  </Svg>
);

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}>
    <path d="M20 12a8 8 0 1 1-2.3-5.6" />
    <path d="M20 4.5v4.5h-4.5" />
  </Svg>
);

export const IconStop = (p: IconProps) => (
  <Svg {...p}>
    <polygon points="8.2 3.5 15.8 3.5 20.5 8.2 20.5 15.8 15.8 20.5 8.2 20.5 3.5 15.8 3.5 8.2" />
    <path d="M12 8v4.5M12 16v.2" />
  </Svg>
);
