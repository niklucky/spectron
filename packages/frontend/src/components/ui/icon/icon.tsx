const paths = {
  copy: "M9 9h12v12H9z M15 9V3H3v12h6",
  chat: "M21 12a8 8 0 0 1-8 8H6l-3 3V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z",
  history: "M3 11a9 9 0 1 1 2 7 M3 4v7h7 M12 7v5l3 2",
  edit: "M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  chats:
    "M4 3h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 1-2z M18 8h2a2 2 0 0 1 2 2v11l-4-3h-6a2 2 0 0 1-2-2",
  inbox:
    "M22 12h-6l-2 3h-4l-2-3H2 M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z",
  pulse: "M3 12h4l3-7 4 14 3-7h4",
  book: "M4 4.5A2.5 2.5 0 0 1 6.5 2H20v17H6.5A2.5 2.5 0 0 0 4 21.5z M4 19.5A2.5 2.5 0 0 1 6.5 17H20",
  board: "M3 4h5v16H3z M9.5 4h5v11h-5z M16 4h5v7h-5z",
  gantt: "M3 5.5h8 M8 12h9 M13 18.5h8",
  widget: "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M17 14v6 M14 17h6",
  command: "M15 6a3 3 0 1 1 3 3h-3zm0 0v12m0-12H9m6 12a3 3 0 1 0 3-3h-3zm0 0H9m0-12a3 3 0 1 0-3 3h3zm0 0v12m0 0a3 3 0 1 1-3-3h3z",
  overview:
    "M3 4.5A1.5 1.5 0 0 1 4.5 3h4A1.5 1.5 0 0 1 10 4.5v4A1.5 1.5 0 0 1 8.5 10h-4A1.5 1.5 0 0 1 3 8.5z M14 4.5A1.5 1.5 0 0 1 15.5 3h4A1.5 1.5 0 0 1 21 4.5v4a1.5 1.5 0 0 1-1.5 1.5h-4A1.5 1.5 0 0 1 14 8.5z M3 15.5A1.5 1.5 0 0 1 4.5 14h4a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 8.5 21h-4A1.5 1.5 0 0 1 3 19.5z M14 15.5a1.5 1.5 0 0 1 1.5-1.5h4a1.5 1.5 0 0 1 1.5 1.5v4a1.5 1.5 0 0 1-1.5 1.5h-4a1.5 1.5 0 0 1-1.5-1.5z",
  sidebar:
    "M3 7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z M9 3v18",
  panel:
    "M3 7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z M15 3v18",
  /** A floating window: frame with a title bar. */
  window: "M4 7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z M4 9h16",
  /** Dock to the right side: an arrow up against an edge. */
  "dock-right": "M4 12h11 M11 8l4 4-4 4 M20 4v16",
  maximize: "M15 3h6v6 M9 21H3v-6 M21 3l-7 7 M3 21l7-7",
  minimize: "M4 14h6v6 M20 10h-6V4 M14 10l7-7 M3 21l7-7",
  calendar: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M3 10h18 M8 3v4 M16 3v4",
  tag: "M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z M7.5 7.5h.01",
  bold: "M6 4h7a4 4 0 0 1 0 8H6z M6 12h8a4 4 0 0 1 0 8H6z",
  italic: "M10 4h9 M5 20h9 M15 4 9 20",
  "numbered-list": "M10 6h11 M10 12h11 M10 18h11 M3 5l2-1v6 M3 15a2 2 0 1 1 3 2l-3 3h4",
  issues: "M8 4h13 M8 12h13 M8 20h13 M3 4h.01 M3 12h.01 M3 20h.01",
  settings:
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  plus: "M12 5v14 M5 12h14",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z M20 20l-3.5-3.5",
  filter: "M4 6h16 M7 12h10 M10 18h4",
  chevron: "M6 9l6 6 6-6",
  "chevron-right": "M9 6l6 6-6 6",
  reply: "M9 17 4 12l5-5 M20 18v-2a4 4 0 0 0-4-4H4",
  back: "M15 5l-7 7 7 7",
  arrow: "M12 19V5 M5 12l7-7 7 7",
  more: "M5 12h.01 M12 12h.01 M19 12h.01",
  paperclip:
    "m21.4 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48",
  mic: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 11a7 7 0 0 0 14 0 M12 18v3",
  play: "M8 5l11 7-11 7z",
  pause: "M8 5v14 M16 5v14",
  stop: "M7 7h10v10H7z",
  file: "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z M14 3v5h5",
  files:
    "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7z M15 2v5h5 M9 13h6 M9 17h6",
  image: "M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z M9 11.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z m12 4.5-5-5-9 9",
  download: "M12 3v12 M7 10l5 5 5-5 M4 16v5h16v-5",
  close: "M6 6l12 12 M18 6L6 18",
  check: "M5 12l4 4L19 6",
  "check-circle": "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z m-3.5-9 2.5 2.5 5-5",
  checks: "M2 12l4 4L16 6 M11 15l2 2L23 7",
  hash: "M10 3L6 21 M18 3l-4 18 M4 8h17 M3 16h17",
  moon: "M20 15A9 9 0 0 1 9 3a9 9 0 1 0 11 12z",
  sun: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M12 2v2 M12 20v2 M4.9 4.9l1.4 1.4 M17.7 17.7l1.4 1.4 M2 12h2 M20 12h2 M4.9 19.1l1.4-1.4 M17.7 6.3l1.4-1.4",
  user: "M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M4 21v-3a8 5 0 0 1 16 0v3",
  users:
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M22 21v-2a4 4 0 0 0-3-3.9 M16 3.1a4 4 0 0 1 0 7.8",
  globe:
    "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20 M2 12h20 M12 2a20 20 0 0 0 0 20 20 20 0 0 0 0-20",
  logout: "M9 3H3v18h6 M8 12h13 M17 8l4 4-4 4",
  branch: "M6 3v12 M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 9a9 9 0 0 1-9 9",
  pr: "M18 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M13 6h3a2 2 0 0 1 2 2v7 M6 9v12",
  merge:
    "M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M18 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M6 9v6 M6 9a9 9 0 0 0 9 3",
  diff: "M12 3v6 M9 6h6 M4 12h16 M12 15v6",
  github:
    "M9 19c-4 1-4-2-6-2 M9 22v-4c-4-1-6-3-6-6 0-2 1-4 2-5L5 3l4 2a13 13 0 0 1 6 0l4-2v4c1 1 2 3 2 5 0 3-2 5-6 6v4",
  gitlab:
    "M12 21L2 13 5 3l3 8h8l3-8 3 10z M8 11l4 10 4-10 M2 13l6-2 M16 11l6 2",
  telegram: "M22 3L2 11l7 3 3 7 3-6 5 4z M9 14l9-7 M12 21v-6l6-8",
  slack: "M8 3v11 M3 8h11 M16 10v11 M10 16h11 M3 16h1 M8 20v1 M20 8h1 M16 3v1",
  jira: "M12 2l10 10-10 10L2 12z M12 8l4 4-4 4-4-4z",
  link: "M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7 M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7",
  external: "M15 3h6v6 M21 3l-9 9 M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  volume: "M3 9h4l5-5v16l-5-5H3z M16 8a6 6 0 0 1 0 8 M19 4a11 11 0 0 1 0 16",
  sparkle: "M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2z",
  at: "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.9 7.9",
  slash: "M17 4 7 20",
  pin: "M12 17v5 M9 11l-1.5 4h9L15 11V4h1a1 1 0 0 0 0-2H8a1 1 0 0 0 0 2h1z",
  clock: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 7v5l3 2",
  bug: "M8 2l1.9 1.9 M16 2l-1.9 1.9 M9 7.1V6a3 3 0 1 1 6 0v1.1 M12 20c-3.3 0-6-2.7-6-6v-3a6 6 0 0 1 12 0v3c0 3.3-2.7 6-6 6z M12 20v-9 M6.5 13H2 M22 13h-4.5 M6 17l-3 2 M18 17l3 2 M6 9 3 7 M18 9l3-2",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 16v-5 M12 8h.01",
  warning: "M10.3 3.8a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3z M12 9v5 M12 17h.01",
  alert: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 8v5 M12 16h.01",
  send: "M12 19V5 M5 12l7-7 7 7",
  terminal: "M4 17l6-6-6-6 M12 19h8",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  "eye-off": "M3 3l18 18 M10.6 10.6a3 3 0 0 0 4.2 4.2 M9.9 5.1A10.9 10.9 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.2 3.2 M6.6 6.6C3.6 8.6 2 12 2 12s3.5 7 10 7a10.4 10.4 0 0 0 5.4-1.6",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6",
  refresh: "M21 12a9 9 0 1 1-2.6-6.4 M21 3v6h-6",
  "arrow-right": "M5 12h14 M13 6l6 6-6 6",
  bookmark: "M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z",
  zap: "M13 2 3 14h9l-1 8 10-12h-9z",
  wrench: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z",
  flask: "M10 2v7.5a2 2 0 0 1-.2.9l-5.1 10.1a1 1 0 0 0 .9 1.5h12.8a1 1 0 0 0 .9-1.5l-5.1-10.1a2 2 0 0 1-.2-.9V2 M8.5 2h7 M7 16h10",
  flag: "M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z M4 22v-7",
  layers: "M12 2 2 7l10 5 10-5z M2 17l10 5 10-5 M2 12l10 5 10-5",
  question: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3 M12 17h.01",
  /** Drag handle: six dots, drawn as filled circles. */
  grip: "",
} as const;

export type IconName = keyof typeof paths;

export function Icon({
  name,
  size = 16,
  className = "",
  strokeWidth = 1.75,
}: {
  name: IconName;
  size?: number;
  className?: string;
  strokeWidth?: number;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {name === "more" ? (
        [5, 12, 19].map((cx) => (
          <circle
            key={cx}
            cx={cx}
            cy="12"
            r="1.4"
            fill="currentColor"
            stroke="none"
          />
        ))
      ) : name === "grip" ? (
        [9, 15].flatMap((cx) =>
          [6, 12, 18].map((cy) => (
            <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.5" fill="currentColor" stroke="none" />
          )),
        )
      ) : name === "play" ? (
        <path d={paths.play} fill="currentColor" stroke="none" />
      ) : name === "stop" ? (
        <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
      ) : (
        <path d={paths[name]} />
      )}
    </svg>
  );
}
