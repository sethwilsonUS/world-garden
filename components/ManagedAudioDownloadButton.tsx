"use client";

import type { ReactNode, Ref } from "react";
import { AudioDownloadButton } from "@/components/AudioDownloadButton";
import { useArticleAudioExports } from "@/components/ArticleAudioExportProvider";

type ManagedAudioDownloadButtonProps = {
  controlRef?: Ref<HTMLAnchorElement>;
  href: string;
  title: string;
  label: string;
  ariaLabel: string;
  className?: string;
  iconClassName?: string;
  children?: ReactNode;
};

export const ManagedAudioDownloadButton = ({
  controlRef,
  href,
  title,
  label,
  ariaLabel,
  className,
  iconClassName,
  children,
}: ManagedAudioDownloadButtonProps) => {
  const { registerDirectDownload } = useArticleAudioExports();

  return (
    <AudioDownloadButton
      controlRef={controlRef}
      href={href}
      label={label}
      ariaLabel={ariaLabel}
      className={className}
      iconClassName={iconClassName}
      onClick={() => {
        registerDirectDownload({ title, href });
      }}
    >
      {children}
    </AudioDownloadButton>
  );
};
