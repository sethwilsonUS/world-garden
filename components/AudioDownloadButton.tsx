import type { MouseEventHandler, ReactNode, Ref } from "react";

type SharedProps = {
  label: string;
  ariaLabel: string;
  className?: string;
  iconClassName?: string;
  children?: ReactNode;
};

type AudioDownloadButtonAsButton = SharedProps & {
  controlRef?: Ref<HTMLButtonElement>;
  href?: never;
  onClick: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  download?: never;
};

type AudioDownloadButtonAsLink = SharedProps & {
  controlRef?: Ref<HTMLAnchorElement>;
  href: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  disabled?: never;
  download?: boolean | string;
};

type AudioDownloadButtonProps =
  AudioDownloadButtonAsButton | AudioDownloadButtonAsLink;

const baseClassName =
  "inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center gap-[8px] break-words rounded-xl border border-border bg-surface-2 px-[20px] py-[10px] text-center text-sm font-semibold leading-snug transition-colors duration-200 [overflow-wrap:anywhere] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const interactiveClassName =
  "cursor-pointer text-foreground-2 hover:border-accent-border hover:bg-surface-3 hover:text-foreground";

// Dim disabled state with a color token, never opacity, so text keeps a
// predictable contrast ratio.
const disabledClassName = "cursor-not-allowed border-dashed text-muted";

const DownloadIcon = ({ className = "shrink-0" }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    width={16}
    height={16}
    aria-hidden="true"
    className={className}
  >
    <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const DownloadSpinnerIcon = ({
  className = "animate-spin shrink-0",
}: {
  className?: string;
}) => (
  <svg
    className={className}
    fill="none"
    viewBox="0 0 24 24"
    width={16}
    height={16}
    aria-hidden="true"
  >
    <circle
      className="opacity-25"
      cx="12"
      cy="12"
      r="10"
      stroke="currentColor"
      strokeWidth="4"
    />
    <path
      className="opacity-75"
      fill="currentColor"
      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
    />
  </svg>
);

export const AudioDownloadButton = (props: AudioDownloadButtonProps) => {
  const className = [
    baseClassName,
    "disabled" in props && props.disabled
      ? disabledClassName
      : interactiveClassName,
    props.className,
  ]
    .filter(Boolean)
    .join(" ");

  const content = props.children ?? (
    <>
      <DownloadIcon className={props.iconClassName} />
      {props.label}
    </>
  );

  if ("href" in props) {
    const { controlRef, href, onClick, download, ariaLabel } =
      props as AudioDownloadButtonAsLink;
    return (
      <a
        ref={controlRef}
        href={href}
        onClick={onClick}
        download={download ?? true}
        aria-label={ariaLabel}
        className={className}
      >
        {content}
      </a>
    );
  }

  const { controlRef, disabled, onClick, ariaLabel } = props;
  // Native disabled drops keyboard focus while the export request is pending.
  return (
    <button
      ref={controlRef}
      type="button"
      onClick={disabled ? undefined : onClick}
      aria-disabled={disabled || undefined}
      aria-label={ariaLabel}
      className={className}
    >
      {content}
    </button>
  );
};
