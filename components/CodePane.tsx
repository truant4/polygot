/**
 * One pane of the two-column view.
 *  - The header's title is a LANGUAGE SELECT (the pane's language, switchable).
 *  - `editable` → a <textarea> (source input); otherwise a read-only,
 *    highlighted <pre> (converted output).
 *  - `copyable` → a floating, always-visible Copy button (output pane).
 *
 * NOTE (deferred): highlighting the editable input needs the textarea-overlay
 * trick — a highlighted <pre> behind a transparent <textarea>, scroll-synced.
 * Output-only for now, as agreed.
 */
"use client";

import { useState } from "react";
import Highlighted from "./Highlighted";
import LanguageCombobox from "./LanguageCombobox";
import type { LanguageSpec } from "@/lib/core/languages";

interface CodePaneProps {
  langId: string;
  onLang: (id: string) => void;
  langLabel: string; // accessible name for the select ("Source language" …)
  sublabel: string; // INPUT / OUTPUT
  value: string;
  editable?: boolean;
  onChange?: (value: string) => void;
  spec?: LanguageSpec;
  placeholder?: string;
  copyable?: boolean;
}

export default function CodePane({
  langId,
  onLang,
  langLabel,
  sublabel,
  value,
  editable = false,
  onChange,
  spec,
  placeholder,
  copyable = false,
}: CodePaneProps) {
  const [copied, setCopied] = useState(false);

  function copy() {
    navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  }

  return (
    <div className="relative flex h-full min-h-[20rem] flex-col">
      <div className="flex items-center justify-between border-b border-[color:var(--line)] px-2 py-1 text-xs">
        <LanguageCombobox value={langId} onChange={onLang} ariaLabel={langLabel} />
        <span className="pr-1 font-semibold uppercase tracking-wide text-neutral-700 dark:text-neutral-300">
          {sublabel}
        </span>
      </div>

      {editable ? (
        <textarea
          value={value}
          spellCheck={false}
          placeholder={placeholder}
          onChange={(e) => onChange?.(e.target.value)}
          className="code-surface min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-sm leading-relaxed outline-none"
        />
      ) : (
        <pre className="code-surface min-h-0 flex-1 overflow-auto p-3 font-mono text-sm leading-relaxed">
          <Highlighted code={value} spec={spec} />
        </pre>
      )}

      {copyable && value && (
        <button
          type="button"
          onClick={copy}
          aria-label="Copy output"
          className="absolute right-2 top-9 inline-flex items-center gap-1.5 rounded-md border border-[color:var(--line)] bg-neutral-50 px-2 py-1 text-xs text-neutral-600 hover:bg-neutral-100 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          {copied ? "Copied!" : "Copy"}
        </button>
      )}
    </div>
  );
}
