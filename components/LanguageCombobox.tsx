/**
 * Searchable language picker (ARIA combobox + listbox popup).
 *
 * Replaces the native <select>: opaque popover (no code bleed-through),
 * consistent across browsers, type-to-filter so it scales as languages grow.
 * Keyboard: ↑/↓ move, Enter picks, Esc closes (focus returns to the trigger),
 * typing filters. Options are grouped by type category.
 */
"use client";

import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { LANGUAGES, type Category } from "@/lib/core/languages";

const CATEGORY_LABEL: Record<Category, string> = {
  static: "Statically typed",
  dynamic: "Dynamically typed",
  functional: "Functional",
};

const ALL = Object.values(LANGUAGES);

interface LanguageComboboxProps {
  value: string;
  onChange: (id: string) => void;
  ariaLabel: string;
}

export default function LanguageCombobox({
  value,
  onChange,
  ariaLabel,
}: LanguageComboboxProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const listId = useId();
  const optId = (i: number) => `${listId}-opt-${i}`;
  const current = LANGUAGES[value];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ALL;
    return ALL.filter(
      (l) =>
        l.label.toLowerCase().includes(q) || l.id.toLowerCase().includes(q),
    );
  }, [query]);

  function openMenu() {
    setQuery("");
    const idx = ALL.findIndex((l) => l.id === value);
    setActive(idx < 0 ? 0 : idx);
    setOpen(true);
  }
  function closeMenu(returnFocus = true) {
    setOpen(false);
    if (returnFocus) buttonRef.current?.focus();
  }
  function pick(id: string) {
    onChange(id);
    closeMenu();
  }

  // focus the search field when the popover opens
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  // keep the active index valid as the filtered list shrinks
  useEffect(() => {
    setActive((a) => Math.min(a, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  // close on outside click
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // keep the active option scrolled into view
  useEffect(() => {
    if (open) document.getElementById(optId(active))?.scrollIntoView({ block: "nearest" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, open]);

  function onKeyDown(e: React.KeyboardEvent) {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        setActive((a) => Math.min(a + 1, filtered.length - 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        setActive((a) => Math.max(a - 1, 0));
        break;
      case "Enter":
        e.preventDefault();
        if (filtered[active]) pick(filtered[active].id);
        break;
      case "Escape":
        e.preventDefault();
        closeMenu();
        break;
      case "Tab":
        setOpen(false);
        break;
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        className="-ml-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-sm font-semibold text-neutral-800 hover:bg-neutral-100 dark:text-neutral-100 dark:hover:bg-neutral-800"
      >
        {current?.label ?? value}
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="text-neutral-400"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div className="absolute left-0 top-full z-20 mt-1 w-56 rounded-lg border border-[color:var(--line)] bg-white p-1 shadow-lg dark:bg-neutral-900">
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={filtered[active] ? optId(active) : undefined}
            aria-label={`${ariaLabel}, search`}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search languages…"
            className="mb-1 w-full rounded border-b border-[color:var(--line)] bg-transparent px-2 py-1 text-sm outline-none"
          />
          <ul
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            className="max-h-56 overflow-auto"
          >
            {filtered.length === 0 && (
              <li className="px-2 py-2 text-sm text-neutral-400">No match</li>
            )}
            {filtered.map((l, i) => {
              const showHeader =
                i === 0 || l.category !== filtered[i - 1].category;
              return (
                <Fragment key={l.id}>
                  {showHeader && (
                    <li
                      role="presentation"
                      className="px-2 pb-0.5 pt-2 text-xs uppercase tracking-wide text-neutral-400"
                    >
                      {CATEGORY_LABEL[l.category]}
                    </li>
                  )}
                  <li
                    id={optId(i)}
                    role="option"
                    aria-selected={l.id === value}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(l.id)}
                    className={`flex cursor-pointer items-center justify-between rounded px-2 py-1 text-sm ${
                      i === active ? "bg-neutral-100 dark:bg-neutral-800" : ""
                    }`}
                  >
                    <span>{l.label}</span>
                    {l.id === value && (
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M20 6L9 17l-5-5" />
                      </svg>
                    )}
                  </li>
                </Fragment>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
