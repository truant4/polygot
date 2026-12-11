/** Actions bar above the editor. Extracted so the page stays declarative. */
"use client";

interface ToolbarProps {
  onSample: () => void;
  onClear: () => void;
  onCopy: () => void;
  copied: boolean;
}

export default function Toolbar({
  onSample,
  onClear,
  onCopy,
  copied,
}: ToolbarProps) {
  return (
    <div className="flex flex-wrap gap-2">
      <button
        onClick={onSample}
        className="rounded-md bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500"
      >
        Load sample
      </button>
      <button
        onClick={onClear}
        className="rounded-md border border-[color:var(--line)] px-3 py-1.5 text-sm font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        Clear
      </button>
      <button
        onClick={onCopy}
        className="rounded-md border border-[color:var(--line)] px-3 py-1.5 text-sm font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
      >
        {copied ? "Copied!" : "Copy output"}
      </button>
    </div>
  );
}
