/** Guest-menu-only icons matching components/icons.tsx (24px grid, 1.7px stroke,
 *  rounded caps/joins) so shared components/icons.tsx stays untouched. */

type IconProps = { className?: string };

function Svg({ children, className }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ?? "h-5 w-5"}
      aria-hidden
    >
      {children}
    </svg>
  );
}

export const IconMinus = (p: IconProps) => (
  <Svg {...p}>
    <path d="M5.5 12h13" />
  </Svg>
);

export const IconTrash = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 6.5h15" />
    <path d="M9 6.5V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v1.5" />
    <path d="M6.5 6.5 7.4 18a2 2 0 0 0 2 1.8h5.2a2 2 0 0 0 2-1.8l.9-11.5" />
    <path d="M10 10.5v5M14 10.5v5" />
  </Svg>
);

export const IconRefresh = (p: IconProps) => (
  <Svg {...p}>
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3L19.5 9" />
    <path d="M19.5 4.5V9H15" />
  </Svg>
);

export const IconPencil = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 20l1.2-4.6L16 4.600a2 2 0 0 1 2.800 0l.6.6a2 2 0 0 1 0 2.800L8.600 18.800 4 20Z" />
    <path d="M14 6.600l3.400 3.400" />
  </Svg>
);

export const IconErase = (p: IconProps) => (
  <Svg {...p}>
    <path d="M9 5.500h10a1.500 1.500 0 0 1 1.500 1.500v10a1.500 1.500 0 0 1-1.500 1.500H9L3 12l6-6.500Z" />
    <path d="M12 9.500l5 5M17 9.500l-5 5" />
  </Svg>
);

/** The tick that draws itself when an order lands. */
export const IconTickDraw = ({ className }: IconProps) => (
  <svg
    viewBox="0 0 68 68"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.750"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={`gm-draw ${className ?? ""}`}
    aria-hidden
  >
    <circle pathLength={1} cx="34" cy="34" r="32" transform="rotate(-90 34 34)" />
    <path pathLength={1} d="M21.500 35l8.700 8.700L47 25.500" />
  </svg>
);
