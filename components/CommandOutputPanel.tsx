"use client";

import type { Translate } from "@/lib/i18n/types";

interface Props {
  title: string;
  text: string;
  translate: Translate;
  onClose: () => void;
}

/**
 * What `/prompt`, `/context` and `/drop` answer with: one command's preformatted text in the
 * top panel's place. The text comes from pi's own commands (server-side), so it stays English.
 */
export function CommandOutputPanel({ title, text, translate, onClose }: Props) {
  return (
    <section className="system-prompt-panel command-output-panel" aria-label={title}>
      <div className="command-output-header">
        <span className="command-output-title">{title}</span>
        <button
          type="button"
          className="command-output-close"
          onClick={onClose}
          title={translate("chat.close")}
          aria-label={translate("chat.close")}
        >
          ×
        </button>
      </div>
      <div className="system-prompt-scroll">
        <div className="system-prompt-text">{text}</div>
      </div>
    </section>
  );
}
