"use client";

import { useMemo } from "react";
import { renderMarkdown } from "@/shared/utils/markdown";
import { cn } from "@/shared/utils/cn";

export default function MarkdownContent({ text, className }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return (
    <div
      className={cn("dialog-md break-words", className)}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
