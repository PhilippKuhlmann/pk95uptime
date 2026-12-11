import kitIcons from '../ui-kit/icons.json';

/** Heroicons outline paths that the kit does not carry. */
const EXTRA = {
  bell: 'M14.857 17.082a23.848 23.848 0 005.454-1.31A8.967 8.967 0 0118 9.75v-.7V9A6 6 0 006 9v.75a8.967 8.967 0 01-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 01-5.714 0m5.714 0a3 3 0 11-5.714 0',
  chart:
    'M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z',
  'arrow-up': 'M4.5 15.75l7.5-7.5 7.5 7.5',
  'arrow-down': 'M19.5 8.25l-7.5 7.5-7.5-7.5',
} as const;

const PATHS: Record<string, string> = { ...kitIcons, ...EXTRA };

export type IconName = keyof typeof kitIcons | keyof typeof EXTRA;

type IconProps = { name: IconName; className?: string; sw?: number };

/** x-icon of PK95 Core: an outline icon, 20 px unless the class says otherwise. */
export function Icon({ name, className = 'h-5 w-5', sw = 1.5 }: IconProps) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={sw} aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" d={PATHS[name]} />
    </svg>
  );
}

/** The small "!" in a circle of field errors and the error banner. */
export function ErrorMark({ className }: { className: string }) {
  return (
    <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path
        fillRule="evenodd"
        d="M18 10A8 8 0 11 2 10a8 8 0 0116 0zm-9-4a1 1 0 012 0v5a1 1 0 01-2 0V6zm1 9a1.25 1.25 0 110-2.5 1.25 1.25 0 010 2.5z"
        clipRule="evenodd"
      />
    </svg>
  );
}
