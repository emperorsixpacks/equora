"use client";
import { ViewTransition, type ReactNode } from "react";

/** Wraps a page's content so moving between routes cross-fades it with a small lift. Put it in pages, not layouts. */
export function PageTransition({ children }: { children: ReactNode }) {
  return <ViewTransition enter="page" exit="page" default="none">{children}</ViewTransition>;
}
